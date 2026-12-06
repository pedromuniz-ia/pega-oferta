import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface AdapterConfig {
  whatsappToken: string;
  uazapiServer?: string;
  uazapiInstanceToken?: string;
  espelhoFile: string;
  statusCacheTtlMs?: number;
  maxRequestBytes?: number;
  maxUpstreamBytes?: number;
}

type JsonRecord = Record<string, unknown>;
type State = "desconectado" | "reconectando" | "conectado";

interface InstanceStatus {
  estado: State;
  nome: string;
  numero: string | null;
  ultima_queda: string;
}

interface GroupInfo {
  jid: string;
  nome: string;
  participantes: number;
  souAdmin: boolean;
}

const INSTANCE_ID = "principal";
const GROUP_CACHE_TTL_MS = 5 * 60_000;
const STATUS_CACHE_TTL_MS = 5_000;
const PANEL_STATUS_WAIT_MS = 400;
const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const DISCONNECTED: InstanceStatus = {
  estado: "desconectado",
  nome: "WhatsApp Principal",
  numero: null,
  ultima_queda: "",
};
const INVITE_UNAVAILABLE = "WhatsApp desconectado ou JID invalido.";
const INVITE_DENIED = "Sem permissao de admin para gerar link de convite.";
const SEND_UNAVAILABLE = "WhatsApp desconectado. Escaneie o QR Code em Conexoes.";

export function readInternalSecret(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PEGA_SEGREDO_INTERNO?.trim();
  if (fromEnv) return fromEnv;

  const directory = env.PEGA_DADOS_DIR || fileURLToPath(new URL("../../../dados/", import.meta.url));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "segredo-interno");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (existing) return existing;
    } catch {
      // The shared secret may not exist yet.
    }
    const secret = randomBytes(32).toString("hex");
    const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temp, secret, { mode: 0o600, flag: "wx" });
      fs.linkSync(temp, file);
      return secret;
    } catch {
      // A concurrent process may have installed the shared secret first.
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  throw new Error(`Nao foi possivel criar ${file}`);
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AdapterConfig {
  return {
    whatsappToken: env.WHATSAPP_TOKEN?.trim() || readInternalSecret(env),
    uazapiServer: env.UAZAPI_SERVER?.trim(),
    uazapiInstanceToken: env.UAZAPI_INSTANCE_TOKEN?.trim(),
    espelhoFile: env.PEGA_DADOS_DIR
      ? path.join(env.PEGA_DADOS_DIR, "uazapi-espelho.json")
      : path.resolve(process.cwd(), ".espelho.json"),
  };
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function textValue(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function phoneNumber(value: string): string {
  return value.split(/[:@]/, 1)[0].replace(/\D/g, "");
}

function samePhoneNumber(first: string | null, second: string): boolean {
  if (!first || !second) return false;
  return first === second || (
    first.startsWith("55") && first.slice(0, 4) === second.slice(0, 4) && first.slice(-8) === second.slice(-8)
  );
}

function instanceStatus(payload: unknown): InstanceStatus {
  const data = asRecord(payload);
  const instance = asRecord(data.instance);
  const connection = asRecord(data.status);
  const state = textValue(instance.status, data.status, connection.status).toLowerCase();
  let estado: State = "desconectado";
  if (["connected", "open", "online"].includes(state)) estado = "conectado";
  if (["connecting", "reconnecting"].includes(state)) estado = "reconectando";

  const owner = textValue(
    instance.owner, instance.phone, instance.number,
    asRecord(connection.jid).user, data.owner, data.phone, data.number,
  );
  return {
    estado,
    nome: textValue(instance.name, data.name) || DISCONNECTED.nome,
    numero: phoneNumber(owner) || null,
    ultima_queda: textValue(instance.lastDisconnect, data.lastDisconnect),
  };
}

function formatGroups(entries: unknown[], numero: string | null): GroupInfo[] {
  const groups = new Map<string, GroupInfo>();

  for (const entry of entries) {
    const group = asRecord(entry);
    const jid = textValue(group.JID, group.jid);
    if (!jid || groups.has(jid)) continue;
    const participants = group.ParticipantCount ?? group.Participants ?? group.participants;
    groups.set(jid, {
      jid,
      nome: textValue(group.Name, group.name) || jid,
      participantes: Array.isArray(participants) ? participants.length
        : typeof participants === "number" ? participants : 0,
      souAdmin: group.IsAdmin === true || group.OwnerIsAdmin === true ||
        [group.OwnerJID, group.OwnerPN, group.Owner, group.owner]
          .some((owner) => samePhoneNumber(numero, phoneNumber(textValue(owner)))),
    });
  }

  return [...groups.values()].sort((a, b) =>
    Number(b.souAdmin) - Number(a.souAdmin) || b.participantes - a.participantes,
  );
}

function mirrorSet(value: unknown): Set<string> {
  const groups = Array.isArray(value) ? value.map((jid) => textValue(jid)).filter(Boolean) : [];
  return new Set(groups);
}

function loadMirrors(file: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return mirrorSet(Array.isArray(saved) ? saved : asRecord(saved).grupos);
  } catch {
    return new Set();
  }
}

function saveMirrors(file: string, groups: Set<string>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify([...groups], null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const privateIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  privateIpv4.addSubnet(network, prefix);
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const specialIpv6 = new BlockList();
specialIpv6.addSubnet("2001::", 23, "ipv6");
specialIpv6.addSubnet("2001:db8::", 32, "ipv6");
specialIpv6.addSubnet("2002::", 16, "ipv6");
specialIpv6.addSubnet("3fff::", 20, "ipv6");

function isPublicIp(address: string): boolean {
  if (isIP(address) === 4) return !privateIpv4.check(address);
  return globalIpv6.check(address, "ipv6") && !specialIpv6.check(address, "ipv6");
}

async function publicImageUrl(value: string): Promise<string> {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (isIP(host)) return isPublicIp(host) ? url.href : "";
    if (!host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local")) return "";
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicIp(address)) ? url.href : "";
  } catch {
    return "";
  }
}

class UpstreamError extends Error {
  status: number;

  constructor(status: number) {
    super("Falha no envio pelo WhatsApp.");
    this.status = status;
  }
}

class PayloadTooLargeError extends Error {}

function upstreamBase(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
      return url.href.replace(/\/+$/, "");
    }
  } catch {
    // An invalid upstream URL leaves the adapter disconnected.
  }
}

async function readJson(req: http.IncomingMessage, maxBytes: number): Promise<JsonRecord> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return total ? asRecord(JSON.parse(Buffer.concat(chunks, total).toString("utf8"))) : {};
}

async function readLimitedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new UpstreamError(502);
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamError(502);
    }
    chunks.push(value);
  }
  return total ? JSON.parse(Buffer.concat(chunks, total).toString("utf8")) : null;
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function createAdapterServer(config: AdapterConfig) {
  const base = upstreamBase(config.uazapiServer);
  const token = config.uazapiInstanceToken;
  const internalTokenHash = createHash("sha256").update(config.whatsappToken).digest();
  const statusTtl = config.statusCacheTtlMs ?? STATUS_CACHE_TTL_MS;
  const maxRequestBytes = config.maxRequestBytes ?? MAX_REQUEST_BYTES;
  const maxUpstreamBytes = config.maxUpstreamBytes ?? MAX_UPSTREAM_BYTES;
  let mirroredGroups = loadMirrors(config.espelhoFile);
  let status = DISCONNECTED;
  let statusExpires = 0;
  let pendingStatus: Promise<InstanceStatus> | undefined;
  let cachedGroups: { groups: GroupInfo[]; expires: number; numero: string | null } | undefined;
  let pendingGroups: { numero: string | null; promise: Promise<GroupInfo[]> } | undefined;

  async function upstream(route: string, body?: JsonRecord, timeout?: AbortSignal): Promise<unknown> {
    if (!base || !token) throw new UpstreamError(503);
    const response = await fetch(base + route, {
      method: body ? "POST" : "GET",
      headers: body ? { token, "Content-Type": "application/json" } : { token },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: timeout ?? AbortSignal.timeout(route === "/instance/status" ? 5_000 : route.startsWith("/send/") ? 60_000 : 15_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new UpstreamError(response.status);
    }
    const payload: unknown = response.status === 204 ? null : await readLimitedJson(response, maxUpstreamBytes);
    const result = asRecord(payload);
    if (result.success === false || result.ok === false || result.error) throw new UpstreamError(response.status);
    return payload;
  }

  async function fetchStatus(): Promise<InstanceStatus> {
    try {
      status = instanceStatus(await upstream("/instance/status"));
    } catch {
      status = DISCONNECTED;
    }
    statusExpires = Date.now() + statusTtl;
    return status;
  }

  function getStatus(force = false): Promise<InstanceStatus> {
    if (!base || !token) return Promise.resolve(DISCONNECTED);
    if (pendingStatus) return pendingStatus;
    if (!force && Date.now() < statusExpires) return Promise.resolve(status);
    pendingStatus = fetchStatus().finally(() => { pendingStatus = undefined; });
    return pendingStatus;
  }

  async function getPanelStatus(force: boolean): Promise<InstanceStatus> {
    // Let a slow upstream refresh complete for the next request.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        getStatus(force),
        new Promise<InstanceStatus>((resolve) => {
          timer = setTimeout(() => resolve(status), PANEL_STATUS_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function summarize(current: InstanceStatus) {
    return {
      id: INSTANCE_ID,
      ...current,
      qr: null,
      grupos_count: cachedGroups?.numero === current.numero ? cachedGroups.groups.length : 0,
    };
  }

  async function fetchGroups(numero: string | null): Promise<GroupInfo[]> {
    const timeout = AbortSignal.timeout(15_000);
    const entries: unknown[] = [];
    let offset = 0;
    while (true) {
      const body = offset ? { noParticipants: true, offset } : { noParticipants: true };
      const payload = await upstream("/group/list", body, timeout);
      const page = asRecord(payload);
      const groups = Array.isArray(payload) ? payload : page.groups;
      if (Array.isArray(groups)) entries.push(...groups);

      const { hasMore, nextOffset } = asRecord(page.pagination);
      if (hasMore !== true) return formatGroups(entries, numero);
      if (typeof nextOffset !== "number" || !Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
        throw new Error("Invalid group pagination");
      }
      offset = nextOffset;
    }
  }

  async function getGroups(force: boolean, current: InstanceStatus): Promise<GroupInfo[]> {
    if (!force && cachedGroups?.numero === current.numero && Date.now() < cachedGroups.expires) {
      return cachedGroups.groups;
    }
    if (pendingGroups?.numero === current.numero) return pendingGroups.promise;
    const promise = fetchGroups(current.numero)
      .then((groups) => {
        if (pendingGroups?.promise === promise) {
          cachedGroups = { groups, expires: Date.now() + GROUP_CACHE_TTL_MS, numero: current.numero };
        }
        return groups;
      })
      .catch(() => cachedGroups?.numero === current.numero ? cachedGroups.groups : [])
      .finally(() => {
        if (pendingGroups?.promise === promise) pendingGroups = undefined;
      });
    pendingGroups = { numero: current.numero, promise };
    return promise;
  }

  async function send(body: JsonRecord, res: http.ServerResponse): Promise<void> {
    const destination = textValue(body.destino);
    const number = destination.includes("@") ? destination : destination.replace(/\D/g, "");
    const text = textValue(body.texto);
    if (!number || !text) return respond(res, 400, { erro: "Informe destino e texto." });

    const instance = textValue(body.instancia);
    if ((instance && instance !== INSTANCE_ID) || !base || !token) {
      return respond(res, 503, { erro: SEND_UNAVAILABLE });
    }

    const file = textValue(body.imagem_base64) || await publicImageUrl(textValue(body.imagem_url));
    try {
      let result: unknown;
      if (file) {
        try {
          result = await upstream("/send/media", { number, type: "image", file, text });
        } catch (error) {
          if (!(error instanceof UpstreamError) || ![400, 415, 422].includes(error.status)) throw error;
          result = await upstream("/send/text", { number, text });
        }
      } else {
        result = await upstream("/send/text", { number, text });
      }
      const sent = asRecord(result);
      const id = textValue(sent.messageid, sent.messageId, sent.id, asRecord(sent.key).id) || null;
      respond(res, 200, { ok: true, id, instancia: INSTANCE_ID });
    } catch {
      respond(res, 503, { erro: "Falha no envio pelo WhatsApp." });
    }
  }

  const server = http.createServer(async (req, res) => {
    const received = req.headers["x-whatsapp-token"];
    if (typeof received !== "string" || !received ||
        !timingSafeEqual(createHash("sha256").update(received).digest(), internalTokenHash)) {
      return respond(res, 401, { erro: "Token invalido." });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      const type = req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      if (type && type !== "application/json") {
        return respond(res, 415, { erro: "Envie o corpo como application/json." });
      }
    }

    try {
      const url = new URL(req.url || "/", "http://localhost");
      const route = url.pathname;
      const force = url.searchParams.get("forcar") === "1";

      if (req.method === "GET" && route === "/status") {
        const current = await getPanelStatus(force);
        return respond(res, 200, {
          estado: current.estado,
          qr: null,
          numero: current.numero,
          grupos_espelhados: [...mirroredGroups],
          instancias: [summarize(current)],
        });
      }

      if (req.method === "POST" && route === "/conectar") {
        await readJson(req, maxRequestBytes);
        return respond(res, 200, { ok: true, instancia: summarize(status), estado: status.estado, qr: null });
      }

      if (req.method === "POST" && route === "/desconectar") {
        await readJson(req, maxRequestBytes);
        return respond(res, 200, { ok: true, instancia: INSTANCE_ID, qr: null });
      }

      if (req.method === "GET" && route === "/grupos") {
        const instance = url.searchParams.get("instancia")?.trim();
        if (instance && ![INSTANCE_ID, "todas"].includes(instance)) {
          return respond(res, 200, { grupos: [] });
        }
        const current = await getStatus(force);
        const groups = current.estado === "conectado" ? await getGroups(force, current) : [];
        return respond(res, 200, {
          grupos: groups.map((group) => ({
            ...group,
            espelhando: mirroredGroups.has(group.jid),
            instancia: INSTANCE_ID,
            instancia_nome: current.nome,
            numero: current.numero,
          })),
        });
      }

      if (req.method === "GET" && route === "/convite") {
        const jid = url.searchParams.get("jid")?.trim();
        const instance = url.searchParams.get("instancia")?.trim();
        if (!jid || (instance && instance !== INSTANCE_ID) || (await getStatus()).estado !== "conectado") {
          return respond(res, 400, { erro: INVITE_UNAVAILABLE });
        }
        try {
          const invite = asRecord(await upstream(`/group/invitelink/${encodeURIComponent(jid)}`));
          const fullLink = textValue(invite.inviteLink, invite.invite_link, invite.link, invite.inviteUrl);
          const code = textValue(invite.inviteCode, invite.code);
          const link = fullLink || (code ? `https://chat.whatsapp.com/${code}` : "");
          return respond(res, 200, { ok: true, link });
        } catch {
          return respond(res, 403, { erro: INVITE_DENIED });
        }
      }

      if (req.method === "POST" && route === "/espelho") {
        const next = mirrorSet((await readJson(req, maxRequestBytes)).grupos);
        saveMirrors(config.espelhoFile, next);
        mirroredGroups = next;
        return respond(res, 200, { ok: true, grupos_espelhados: [...next], importadas_historico: 0 });
      }

      if (req.method === "POST" && route === "/enviar") {
        return await send(await readJson(req, maxRequestBytes), res);
      }

      respond(res, 404, { erro: "Rota nao encontrada." });
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return respond(res, 413, { erro: "Corpo muito grande." });
      }
      respond(res, 500, { erro: "Erro interno" });
    }
  });

  return { server, warmStatus: () => getStatus() };
}
