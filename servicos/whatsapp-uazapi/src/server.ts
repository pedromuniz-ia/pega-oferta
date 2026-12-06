import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

interface AdapterConfig {
  whatsappToken: string;
  uazapiServer?: string;
  uazapiInstanceToken?: string;
  espelhoFile: string;
  instanciasFile?: string;
  allowLocalServer?: boolean;
  statusCacheTtlMs?: number;
  maxRequestBytes?: number;
  maxUpstreamBytes?: number;
}

type JsonRecord = Record<string, unknown>;
type State = "desconectado" | "aguardando_qr" | "reconectando" | "conectado";

interface InstanceStatus {
  estado: State;
  nome: string;
  qr: string | null;
  numero: string | null;
  ultima_queda: string;
}

interface GroupInfo {
  jid: string;
  nome: string;
  participantes: number;
  souAdmin: boolean;
}

interface SavedInstance {
  id: string;
  nome: string;
  server: string;
  token: string;
}

interface RegisteredInstance {
  settings: SavedInstance;
  source: "env" | "file";
  status: InstanceStatus;
  statusExpires: number;
  pendingStatus?: Promise<InstanceStatus>;
  cachedGroups?: { groups: GroupInfo[]; expires: number; numero: string | null };
  pendingGroups?: { numero: string | null; promise: Promise<GroupInfo[]> };
  pendingConnection?: Promise<unknown>;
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
  qr: null,
  numero: null,
  ultima_queda: "",
};
const INVITE_UNAVAILABLE = "WhatsApp desconectado ou JID invalido.";
const INVITE_DENIED = "Sem permissao de admin para gerar link de convite.";
const SEND_UNAVAILABLE = "WhatsApp desconectado. Escaneie o QR Code em Conexoes.";
const INSTANCE_NOT_FOUND = "Instancia nao encontrada.";
const INVALID_SERVER = "URL do servidor uazapi invalida ou bloqueada.";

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
    instanciasFile: env.PEGA_DADOS_DIR
      ? path.join(env.PEGA_DADOS_DIR, "uazapi-instancias.json")
      : path.resolve(process.cwd(), ".uazapi-instancias.json"),
    allowLocalServer: (env.PEGA_PERMITIR_ENDPOINT_LOCAL || "").trim() === "1",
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

function normalizeQr(input: unknown): string | null {
  const value = textValue(input);
  const prefix = value.match(/^data:image\/(?:png|jpeg|gif|webp);base64,/i)?.[0];
  const raw = prefix ? value.slice(prefix.length) : value;
  if (!/^[a-z0-9+/]{2,}={0,2}$/i.test(raw)) return null;
  const canonical = Buffer.from(raw, "base64").toString("base64");
  if (raw !== canonical && raw !== canonical.replace(/=+$/, "")) return null;
  return prefix ? value : `data:image/png;base64,${raw}`;
}

function instanceStatus(payload: unknown): InstanceStatus | undefined {
  const data = asRecord(payload);
  const instance = asRecord(data.instance);
  const connection = asRecord(data.status);
  const state = textValue(instance.status, data.status, connection.status).toLowerCase();
  const connected = connection.connected ?? instance.connected ?? data.connected;
  const qr = [instance.qrcode, data.qrcode, data.qr, data.base64, asRecord(data.data).qrcode]
    .map(normalizeQr).find(Boolean) ?? null;
  let estado: State = "desconectado";
  if (["connected", "open", "online"].includes(state) || (!state && connected === true)) estado = "conectado";
  else if (qr || ["qr", "qrcode", "waiting_qr", "pair", "pairing"].includes(state)) estado = "aguardando_qr";
  else if (["connecting", "reconnecting"].includes(state)) estado = "reconectando";
  else if (state ? !["disconnected", "close", "closed", "offline", "hibernated"].includes(state) : connected !== false) return;

  const owner = textValue(
    instance.owner, instance.phone, instance.number,
    asRecord(connection.jid).user, data.owner, data.phone, data.number,
  );
  return {
    estado,
    nome: textValue(instance.name, data.name),
    qr: estado === "conectado" ? null : qr,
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

function savePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function loadInstances(file: string): SavedInstance[] {
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(entries)) throw new Error("Invalid instance registry");
    return entries.map((entry) => {
      const record = asRecord(entry);
      const id = textValue(record.id);
      const server = upstreamBase(textValue(record.server));
      const token = textValue(record.token);
      if (!id || !server || !token) throw new Error("Invalid instance registry entry");
      return { id, nome: textValue(record.nome), server, token };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Could not load the uazapi instance registry");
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

class BlockedServerError extends Error {}

async function publicAddresses(url: URL): Promise<LookupAddress[]> {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(host);
  try {
    const addresses = family ? [{ address: host, family }]
      : host.includes(".") && !host.endsWith(".localhost") && !host.endsWith(".local")
        ? await lookup(host, { all: true }) : [];
    if (addresses.length && addresses.every(({ address }) => isPublicIp(address))) return addresses;
  } catch {
    // A failed lookup is treated as a blocked host.
  }
  throw new BlockedServerError();
}

async function publicImageUrl(value: string): Promise<string> {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    await publicAddresses(url);
    return url.href;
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
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !/[?#]/.test(url.href)) {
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

interface UpstreamResponse {
  status: number;
  body: ReadableStream<Uint8Array> | null;
  contentLength?: string | null;
}

async function requestPublicUpstream(url: URL, options: http.RequestOptions, body?: string): Promise<UpstreamResponse> {
  const addresses = await publicAddresses(url);
  // Reuse the checked addresses for the socket to prevent a second DNS lookup.
  const pinnedLookup: LookupFunction = (_host, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { ...options, lookup: pinnedLookup }, (response) => {
      resolve({
        status: response.statusCode ?? 502,
        body: Readable.toWeb(response) as ReadableStream<Uint8Array>,
        contentLength: response.headers["content-length"],
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function readLimitedJson(response: UpstreamResponse, maxBytes: number): Promise<unknown> {
  const declared = Number(response.contentLength);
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
  const defaultServer = upstreamBase(config.uazapiServer);
  const defaultOrigin = defaultServer ? new URL(defaultServer).origin : undefined;
  const envToken = textValue(config.uazapiInstanceToken);
  const instanciasFile = config.instanciasFile ?? path.resolve(process.cwd(), ".uazapi-instancias.json");
  const internalTokenHash = createHash("sha256").update(config.whatsappToken).digest();
  const statusTtl = config.statusCacheTtlMs ?? STATUS_CACHE_TTL_MS;
  const maxRequestBytes = config.maxRequestBytes ?? MAX_REQUEST_BYTES;
  const maxUpstreamBytes = config.maxUpstreamBytes ?? MAX_UPSTREAM_BYTES;
  let mirroredGroups = loadMirrors(config.espelhoFile);

  function createInstance(settings: SavedInstance, source: RegisteredInstance["source"]): RegisteredInstance {
    return { settings, source, status: DISCONNECTED, statusExpires: 0 };
  }

  const fileInstances = new Map(loadInstances(instanciasFile).map((settings) => [
    settings.id, createInstance(settings, "file"),
  ]));
  const envInstance = defaultServer && envToken ? createInstance({
    id: INSTANCE_ID, nome: "", server: defaultServer, token: envToken,
  }, "env") : undefined;

  function instanceById(id: string): RegisteredInstance | undefined {
    return fileInstances.get(id) ?? (id === INSTANCE_ID ? envInstance : undefined);
  }

  function instances() {
    const saved = [...fileInstances.values()];
    return envInstance && !fileInstances.has(INSTANCE_ID) ? [envInstance, ...saved] : saved;
  }

  async function upstream(
    instance: Pick<SavedInstance, "server" | "token">,
    route: string,
    body?: JsonRecord,
    timeout?: AbortSignal,
  ): Promise<unknown> {
    const { server, token } = instance;
    const url = new URL(server + route);
    const json = body ? JSON.stringify(body) : undefined;
    const method = body ? "POST" : "GET";
    const headers: Record<string, string> = { token };
    if (json !== undefined) headers["Content-Type"] = "application/json";
    const signal = timeout ?? AbortSignal.timeout(
      route === "/instance/status" ? 5_000 : route.startsWith("/send/") ? 60_000 : 15_000,
    );
    let response: UpstreamResponse;
    if (config.allowLocalServer || url.origin === defaultOrigin) {
      const fetched = await fetch(url, { method, headers, body: json, redirect: "error", signal });
      response = { status: fetched.status, body: fetched.body, contentLength: fetched.headers.get("content-length") };
    } else {
      response = await requestPublicUpstream(url, { method, headers, signal }, json);
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {});
      throw new UpstreamError(response.status);
    }
    const payload = response.status === 204 ? null : await readLimitedJson(response, maxUpstreamBytes);
    const result = asRecord(payload);
    if (result.success === false || result.ok === false || result.error) throw new UpstreamError(response.status);
    return payload;
  }

  async function readStatus(instance: Pick<SavedInstance, "server" | "token">): Promise<InstanceStatus> {
    const status = instanceStatus(await upstream(instance, "/instance/status"));
    if (!status) throw new UpstreamError(502);
    return status;
  }

  function cacheStatus(inst: RegisteredInstance, status: InstanceStatus): void {
    if (status.estado !== "conectado" || inst.status.numero !== status.numero) {
      inst.cachedGroups = undefined;
      inst.pendingGroups = undefined;
    }
    inst.status = status;
    inst.statusExpires = Date.now() + statusTtl;
  }

  function getStatus(inst: RegisteredInstance, force = false): Promise<InstanceStatus> {
    if (inst.pendingStatus) return inst.pendingStatus;
    if (!force && Date.now() < inst.statusExpires) return Promise.resolve(inst.status);
    const pending = readStatus(inst.settings)
      .catch(() => DISCONNECTED)
      .then((status) => {
        if (inst.pendingStatus === pending) {
          inst.pendingStatus = undefined;
          cacheStatus(inst, status);
        }
        return inst.status;
      });
    inst.pendingStatus = pending;
    return pending;
  }

  async function waitForPanelStatus(force: boolean): Promise<void> {
    // Let slow upstream refreshes complete for the next request.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(instances().map((inst) => getStatus(inst, force))),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PANEL_STATUS_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function instanceName(inst: RegisteredInstance): string {
    return inst.settings.nome || inst.status.nome || DISCONNECTED.nome;
  }

  function summarize(inst: RegisteredInstance) {
    const { estado, qr, numero, ultima_queda } = inst.status;
    return {
      id: inst.settings.id,
      nome: instanceName(inst),
      estado,
      qr,
      numero,
      grupos_count: inst.cachedGroups?.groups.length ?? 0,
      ultima_queda,
      gerenciada: inst.source === "file",
    };
  }

  function changeConnection(inst: RegisteredInstance, action: () => Promise<void>): Promise<void> {
    const pending = (inst.pendingConnection ?? Promise.resolve()).then(() => {
      if (instanceById(inst.settings.id) !== inst) throw new UpstreamError(404);
      return action();
    });
    inst.pendingConnection = pending.catch(() => {});
    return pending;
  }

  function connect(inst: RegisteredInstance): Promise<void> {
    return changeConnection(inst, async () => {
      const reply = await upstream(inst.settings, "/instance/connect", {});
      const reported = instanceStatus(reply);
      const status = reported?.qr || reported?.estado === "conectado" ? reported
        : await readStatus(inst.settings).catch((error: unknown) => {
          if (reported) return reported;
          throw error;
        });
      inst.pendingStatus = undefined;
      cacheStatus(inst, status);
    });
  }

  function disconnect(inst: RegisteredInstance): Promise<void> {
    return changeConnection(inst, async () => {
      await upstream(inst.settings, "/instance/disconnect", {});
      inst.pendingStatus = undefined;
      cacheStatus(inst, { ...DISCONNECTED, nome: instanceName(inst) });
    });
  }

  function connectedResult(inst: RegisteredInstance) {
    const { estado, qr } = inst.status;
    return { ok: true, instancia: summarize(inst), estado, qr };
  }

  async function register(body: JsonRecord, res: http.ServerResponse): Promise<void> {
    const token = textValue(body.token);
    if (!token) return respond(res, 400, { erro: "Informe o token da instancia uazapi." });
    const suppliedServer = body.uazapi_server || body.server;
    if (suppliedServer && typeof suppliedServer !== "string") return respond(res, 400, { erro: INVALID_SERVER });
    const server = upstreamBase(textValue(body.uazapi_server, body.server) || defaultServer);
    if (!server) return respond(res, 400, { erro: INVALID_SERVER });
    if (instances().some((inst) => inst.settings.server === server && inst.settings.token === token)) {
      return respond(res, 409, { erro: "Esta instancia uazapi ja esta cadastrada." });
    }

    let status: InstanceStatus;
    try {
      status = await readStatus({ server, token });
    } catch (error) {
      return respond(res, 400, {
        erro: error instanceof BlockedServerError
          ? INVALID_SERVER : "Token ou servidor uazapi invalido ou inacessivel.",
      });
    }

    let id = INSTANCE_ID;
    if (instances().length) {
      let timestamp = Date.now();
      do {
        id = `wa_${(timestamp++).toString(36)}`;
      } while (fileInstances.has(id));
    }
    const nome = (textValue(body.nome) || status.nome || (id === INSTANCE_ID ? DISCONNECTED.nome : id)).slice(0, 80);
    const settings = { id, nome, server, token };
    savePrivateJson(instanciasFile, [...fileInstances.values()].map((inst) => inst.settings).concat(settings));
    const inst = createInstance(settings, "file");
    cacheStatus(inst, status);
    fileInstances.set(id, inst);
    if (status.estado !== "conectado") await connect(inst).catch(() => {});
    return respond(res, 200, connectedResult(inst));
  }

  async function firstConnected(registered = instances()): Promise<RegisteredInstance | undefined> {
    const statuses = await Promise.all(registered.map((inst) => getStatus(inst)));
    return registered.find((inst, index) => statuses[index].estado === "conectado" && instanceById(inst.settings.id) === inst);
  }

  async function fetchGroups(inst: RegisteredInstance, numero: string | null): Promise<GroupInfo[]> {
    const timeout = AbortSignal.timeout(15_000);
    const entries: unknown[] = [];
    let offset = 0;
    while (true) {
      const body = offset ? { noParticipants: true, offset } : { noParticipants: true };
      const payload = await upstream(inst.settings, "/group/list", body, timeout);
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

  async function getGroups(inst: RegisteredInstance, force: boolean) {
    const current = await getStatus(inst, force);
    if (current.estado !== "conectado" || instanceById(inst.settings.id) !== inst) return [];
    const groups = await getCachedGroups(inst, current.numero, force);
    if (inst.status.estado !== "conectado" || inst.status.numero !== current.numero ||
        instanceById(inst.settings.id) !== inst) return [];
    return groups.map((group) => ({
      ...group,
      espelhando: mirroredGroups.has(group.jid),
      instancia: inst.settings.id,
      instancia_nome: instanceName(inst),
      numero: current.numero,
    }));
  }

  function getCachedGroups(inst: RegisteredInstance, numero: string | null, force: boolean): Promise<GroupInfo[]> {
    if (!force && inst.cachedGroups?.numero === numero && Date.now() < inst.cachedGroups.expires) {
      return Promise.resolve(inst.cachedGroups.groups);
    }
    if (inst.pendingGroups?.numero === numero) return inst.pendingGroups.promise;
    const promise = fetchGroups(inst, numero)
      .then((groups) => {
        if (inst.pendingGroups?.promise !== promise) return [];
        inst.cachedGroups = { groups, expires: Date.now() + GROUP_CACHE_TTL_MS, numero };
        return groups;
      })
      .catch(() => inst.cachedGroups?.numero === numero ? inst.cachedGroups.groups : [])
      .finally(() => {
        if (inst.pendingGroups?.promise === promise) inst.pendingGroups = undefined;
      });
    inst.pendingGroups = { numero, promise };
    return promise;
  }

  async function send(body: JsonRecord, res: http.ServerResponse): Promise<void> {
    const destination = textValue(body.destino);
    const number = destination.includes("@") ? destination : destination.replace(/\D/g, "");
    const text = textValue(body.texto);
    if (!number || !text) return respond(res, 400, { erro: "Informe destino e texto." });

    const id = textValue(body.instancia);
    const registered = instances();
    const inst = id ? instanceById(id) : registered.length === 1 ? registered[0] : await firstConnected(registered);
    if (!inst || instanceById(inst.settings.id) !== inst) {
      return respond(res, 503, { erro: SEND_UNAVAILABLE });
    }
    if (id && (await getStatus(inst)).estado !== "conectado") {
      return respond(res, 503, {
        erro: `O WhatsApp "${instanceName(inst)}" desse grupo esta desconectado. Reconecte em Conexoes.`,
      });
    }

    const file = textValue(body.imagem_base64) || await publicImageUrl(textValue(body.imagem_url));
    try {
      let result: unknown;
      if (file) {
        try {
          result = await upstream(inst.settings, "/send/media", { number, type: "image", file, text });
        } catch (error) {
          if (!(error instanceof UpstreamError) || ![400, 415, 422].includes(error.status)) throw error;
          result = await upstream(inst.settings, "/send/text", { number, text });
        }
      } else {
        result = await upstream(inst.settings, "/send/text", { number, text });
      }
      const sent = asRecord(result);
      const messageId = textValue(sent.messageid, sent.messageId, sent.id, asRecord(sent.key).id) || null;
      respond(res, 200, { ok: true, id: messageId, instancia: inst.settings.id });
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
      if (type !== "application/json") {
        return respond(res, 415, { erro: "Envie o corpo como application/json." });
      }
    }

    try {
      const url = new URL(req.url || "/", "http://localhost");
      const route = url.pathname;
      const force = url.searchParams.get("forcar") === "1";

      if (req.method === "GET" && route === "/status") {
        await waitForPanelStatus(force);
        const listed = instances().map(summarize);
        const current = listed.find((inst) => inst.estado === "conectado") ?? listed[0] ?? DISCONNECTED;
        return respond(res, 200, {
          estado: current.estado,
          qr: current.qr,
          numero: current.numero,
          grupos_espelhados: [...mirroredGroups],
          instancias: listed,
        });
      }

      if (req.method === "POST" && route === "/conectar") {
        const body = await readJson(req, maxRequestBytes);
        if (body.nova === true) return await register(body, res);
        const id = textValue(body.instancia) || instances()[0]?.settings.id || INSTANCE_ID;
        const inst = instanceById(id);
        if (!inst) return respond(res, 404, { erro: INSTANCE_NOT_FOUND });
        try {
          await connect(inst);
          return respond(res, 200, connectedResult(inst));
        } catch {
          return respond(res, 503, { erro: "Nao foi possivel conectar esta instancia na uazapi." });
        }
      }

      if (req.method === "POST" && route === "/desconectar") {
        const body = await readJson(req, maxRequestBytes);
        const id = textValue(body.instancia) || instances()[0]?.settings.id || INSTANCE_ID;
        const inst = instanceById(id);
        if (!inst) return respond(res, 404, { erro: INSTANCE_NOT_FOUND });
        try {
          await disconnect(inst);
          return respond(res, 200, { ok: true, instancia: id, qr: null });
        } catch {
          return respond(res, 503, { erro: "Nao foi possivel desconectar esta instancia na uazapi." });
        }
      }

      if (req.method === "POST" && route === "/remover") {
        const id = textValue((await readJson(req, maxRequestBytes)).instancia);
        const inst = instanceById(id);
        if (!inst) return respond(res, 404, { erro: INSTANCE_NOT_FOUND });
        if (inst.source !== "file") {
          return respond(res, 400, { erro: "Esta instancia vem do .env; remova UAZAPI_INSTANCE_TOKEN no ambiente." });
        }
        const remaining = [...fileInstances.values()].filter((item) => item !== inst).map((item) => item.settings);
        savePrivateJson(instanciasFile, remaining);
        fileInstances.delete(id);
        return respond(res, 200, { ok: true, instancia: id });
      }

      if (req.method === "GET" && route === "/grupos") {
        const id = url.searchParams.get("instancia")?.trim();
        if (id && id !== "todas") {
          const inst = instanceById(id);
          return respond(res, 200, { grupos: inst ? await getGroups(inst, force) : [] });
        }
        const lists = await Promise.all(instances().map((inst) => getGroups(inst, force)));
        const seen = new Set<string>();
        const grupos = lists.flat().filter((group) => {
          const key = id === "todas" ? `${group.instancia}::${group.jid}` : group.jid;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        return respond(res, 200, { grupos });
      }

      if (req.method === "GET" && route === "/convite") {
        const jid = url.searchParams.get("jid")?.trim();
        if (!jid) return respond(res, 400, { erro: INVITE_UNAVAILABLE });
        const id = url.searchParams.get("instancia")?.trim();
        const inst = id ? instanceById(id) : await firstConnected();
        if (!inst || (id && (await getStatus(inst)).estado !== "conectado") || instanceById(inst.settings.id) !== inst) {
          return respond(res, 400, { erro: INVITE_UNAVAILABLE });
        }
        try {
          const invite = asRecord(await upstream(inst.settings, `/group/invitelink/${encodeURIComponent(jid)}`));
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
        savePrivateJson(config.espelhoFile, [...next]);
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

  return { server, warmStatus: () => Promise.all(instances().map((inst) => getStatus(inst))) };
}
