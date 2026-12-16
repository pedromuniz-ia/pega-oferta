import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdapterServer, loadConfigFromEnv, readInternalSecret } from "../src/server.ts";

const apiToken = "fake-uazapi-token";
const secondToken = "fake-second-token";
const internalToken = "fake-internal-token";
const group = "120363001@g.us";
const rawQr = "aW1hZ2U=";
const qr = `data:image/png;base64,${rawQr}`;
const account = {
  status: "connected",
  name: "Offers",
  owner: "5511900000001:2@s.whatsapp.net",
  lastDisconnect: "2026-12-01T11:00:00Z",
};
const statusCall = { method: "GET", url: "/instance/status", token: apiToken, body: null };
const accessCall = { ...statusCall, url: "/access/me" };
const groupsUrl = "/groups?limit=200";
const servers = [];
const calls = [];
let tempDirectory;
let upstreamUrl;
let reply;

async function listen(server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

before(async () => {
  tempDirectory = await mkdtemp(path.join(tmpdir(), "whatsapp-uazapi-"));
  upstreamUrl = await listen(createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const call = {
      method: req.method,
      url: req.url,
      token: req.headers.token,
      body: raw ? JSON.parse(raw) : null,
      ...(req.headers.inboxid && { inboxid: req.headers.inboxid }),
    };
    calls.push(call);
    const [status, body, headers] = await reply(call);
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }));
});

beforeEach(() => {
  calls.length = 0;
  reply = ({ url }) => url === "/instance/status"
    ? [200, { instance: account, status: { connected: true } }]
    : [404, { error: "Unknown fake endpoint" }];
});

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
});

async function adapter(overrides = {}) {
  const espelhoFile = overrides.espelhoFile ?? path.join(tempDirectory, `mirror-${servers.length}.json`);
  const instanciasFile = overrides.instanciasFile ?? path.join(tempDirectory, `instances-${servers.length}.json`);
  const { server, warmStatus } = createAdapterServer({
    whatsappToken: internalToken,
    uazapiServer: upstreamUrl,
    uazapiInstanceToken: apiToken,
    statusCacheTtlMs: 0,
    ...overrides,
    espelhoFile,
    instanciasFile,
  });
  const base = await listen(server);
  return {
    espelhoFile,
    instanciasFile,
    warmStatus,
    request: async (route, { token = internalToken, body, contentType, signal } = {}) => {
      const headers = {};
      if (token) headers["x-whatsapp-token"] = token;
      if (contentType || body !== undefined) headers["Content-Type"] = contentType ?? "application/json";
      const response = await fetch(base + route, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
        signal,
      });
      return [response.status, await response.json()];
    },
  };
}

test("rejects missing and invalid tokens, and non-JSON writes", async () => {
  const { request } = await adapter();
  for (const token of [null, "x", "fake-internal-tokeN"]) {
    assert.deepEqual(await request("/status", { token }), [401, { erro: "Token invalido." }]);
  }
  assert.deepEqual(
    await request("/espelho", { body: "{}", contentType: "text/plain" }),
    [415, { erro: "Envie o corpo como application/json." }],
  );
  assert.deepEqual(calls, []);
});

test("uses the configured token or creates and reuses the shared secret in the data directory", async () => {
  const PEGA_DADOS_DIR = path.join(tempDirectory, "config");
  const env = { PEGA_DADOS_DIR, WHATSAPP_TOKEN: " panel ", PEGA_SEGREDO_INTERNO: " internal " };
  const configured = loadConfigFromEnv(env);
  assert.equal(configured.whatsappToken, "panel");
  assert.equal(configured.espelhoFile, path.join(PEGA_DADOS_DIR, "uazapi-espelho.json"));
  assert.equal(configured.instanciasFile, path.join(PEGA_DADOS_DIR, "uazapi-instancias.json"));
  assert.equal(configured.allowLocalServer, false);
  assert.equal(loadConfigFromEnv({ ...env, PEGA_PERMITIR_ENDPOINT_LOCAL: " 1 " }).allowLocalServer, true);
  assert.equal(loadConfigFromEnv({ ...env, WHATSAPP_TOKEN: " " }).whatsappToken, "internal");

  const secret = readInternalSecret({ PEGA_DADOS_DIR });
  const secretFile = path.join(PEGA_DADOS_DIR, "segredo-interno");
  assert.match(secret, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(secretFile, "utf8"), secret);
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.equal(loadConfigFromEnv({ PEGA_DADOS_DIR }).whatsappToken, secret);
  assert.equal(loadConfigFromEnv({ WHATSAPP_TOKEN: "panel" }).espelhoFile, path.resolve(".espelho.json"));
  assert.equal(loadConfigFromEnv({ WHATSAPP_TOKEN: "panel" }).instanciasFile, path.resolve(".uazapi-instancias.json"));
});

test("maps instance status and account details using the upstream instance token", async () => {
  const { request } = await adapter();
  assert.deepEqual(await request("/status"), [200, {
    estado: "conectado",
    qr: null,
    numero: "5511900000001",
    grupos_espelhados: [],
    instancias: [{
      id: "principal",
      nome: "Offers",
      estado: "conectado",
      qr: null,
      numero: "5511900000001",
      grupos_count: 0,
      ultima_queda: account.lastDisconnect,
      gerenciada: false,
    }],
  }]);
  for (const [status, expected] of [
    ["open", "conectado"], ["online", "conectado"], ["connecting", "reconectando"],
    ["reconnecting", "reconectando"], ["hibernated", "desconectado"],
  ]) {
    reply = () => [200, { status }];
    const [code, body] = await request("/status");
    assert.equal(code, 200);
    assert.equal(body.estado, expected);
    assert.equal(body.instancias[0].estado, expected);
  }
  reply = () => [200, { instance: { status: "connected" }, status: { jid: { user: "5511900000001" } } }];
  assert.equal((await request("/status"))[1].numero, "5511900000001");
  assert.deepEqual(calls, Array(7).fill(statusCall));
});

test("reuses warmed status and deduplicates concurrent forced refreshes", async () => {
  const { request, warmStatus } = await adapter({ statusCacheTtlMs: 5_000 });
  await warmStatus();
  assert.equal((await request("/status"))[1].estado, "conectado");
  assert.deepEqual(calls, [statusCall]);

  reply = async () => {
    await delay(50);
    return [200, { status: "connecting" }];
  };
  const refreshed = await Promise.all([request("/status?forcar=1"), request("/status?forcar=1")]);
  assert.ok(refreshed.every(([code, body]) => code === 200 && body.estado === "reconectando"));
  assert.deepEqual(calls, [statusCall, statusCall]);
});

test("answers a cold status request within the panel deadline while warming the cache", async () => {
  const { request, warmStatus } = await adapter({ statusCacheTtlMs: 5_000 });
  reply = async () => {
    await delay(700);
    return [200, { instance: account }];
  };
  const pending = warmStatus();
  const [code, body] = await request("/status", { signal: AbortSignal.timeout(500) });
  assert.equal(code, 200);
  assert.equal(body.estado, "desconectado");
  await pending;
  assert.equal((await request("/status"))[1].estado, "conectado");
  assert.deepEqual(calls, [statusCall]);
});

test("serves disconnected responses when either upstream setting is missing", async () => {
  for (const config of [{ uazapiServer: "" }, { uazapiInstanceToken: "" }]) {
    const { request } = await adapter(config);
    const [code, status] = await request("/status");
    assert.equal(code, 200);
    assert.equal(status.estado, "desconectado");
    assert.equal(status.numero, null);
    assert.deepEqual(status.instancias, []);
    assert.deepEqual(await request("/grupos"), [200, { grupos: [] }]);
    assert.equal((await request("/enviar", { body: { destino: group, texto: "Offer" } }))[0], 503);
  }
  assert.deepEqual(calls, []);
});

test("maps and sorts groups, caches the list, and reflects saved mirrors on cached results", async () => {
  const { request, espelhoFile } = await adapter();
  reply = ({ url }) => {
    if (url === "/instance/status") return [200, { instance: account }];
    if (url === "/access/me") return [200, { inbox_id: "r1", inboxes: [{ inbox_id: "r1" }, { inbox_id: "r2" }] }];
    return [200, { groups: [
      { id: "2@g.us", name: "Former owner", is_admin: false, owner: { phone: "5511900000001" }, participant_count: 2 },
      { id: group, name: "Offers", participant_count: 30 },
      { id: "3@g.us", name: "Admin", is_admin: true, participant_count: 3 },
    ], total: 3 }];
  };
  assert.deepEqual(await request("/grupos?instancia=unknown"), [200, { grupos: [] }]);
  assert.deepEqual(calls, []);

  const [code, body] = await request("/grupos?instancia=principal");
  assert.equal(code, 200);
  const instance = { instancia: "principal", instancia_nome: "Offers", numero: "5511900000001" };
  assert.deepEqual(body.grupos, [
    { jid: "3@g.us", nome: "Admin", participantes: 3, espelhando: false, souAdmin: true, ...instance },
    { jid: group, nome: "Offers", participantes: 30, espelhando: false, souAdmin: false, ...instance },
    { jid: "2@g.us", nome: "Former owner", participantes: 2, espelhando: false, souAdmin: false, ...instance },
  ]);
  const groupCall = { ...statusCall, url: groupsUrl, inboxid: "r1" };
  assert.deepEqual(calls, [statusCall, accessCall, groupCall]);

  assert.deepEqual(await request("/espelho", { body: { grupos: [group, ` ${group} `, "", 3] } }), [200, {
    ok: true, grupos_espelhados: [group], importadas_historico: 0,
  }]);
  assert.deepEqual((await request("/status"))[1].grupos_espelhados, [group]);
  assert.equal((await request("/status"))[1].instancias[0].grupos_count, 3);
  assert.equal((await request("/grupos?instancia=todas"))[1].grupos[1].espelhando, true);
  assert.deepEqual(calls.filter(({ url }) => url === groupsUrl), [groupCall]);
  await request("/grupos?forcar=1");
  assert.deepEqual(calls.filter(({ url }) => url === groupsUrl), [groupCall, groupCall]);
  assert.deepEqual(calls.filter(({ url }) => url === "/access/me"), [accessCall]);

  const restarted = await adapter({ espelhoFile });
  assert.deepEqual((await restarted.request("/status"))[1].grupos_espelhados, [group]);
  reply = () => [200, { status: "disconnected" }];
  assert.deepEqual(await request("/grupos"), [200, { grupos: [] }]);
});

test("combines all upstream group pages before sorting and caching", async () => {
  const { request } = await adapter();
  reply = ({ url }) => {
    if (url === "/instance/status") return [200, { instance: account }];
    if (url === "/access/me") return [200, { inbox_id: "r1" }];
    if (url === groupsUrl) return [200, { groups: [{ id: group }], total: 2, next_cursor: "a+b=" }];
    return [200, { groups: [{ id: "2@g.us", name: "Admin", is_admin: true, participant_count: 42 }], total: 2 }];
  };
  const [code, result] = await request("/grupos");
  assert.equal(code, 200);
  assert.deepEqual(result.grupos.map(({ jid, souAdmin, participantes }) => [jid, souAdmin, participantes]), [
    ["2@g.us", true, 42], [group, false, 0],
  ]);
  const pages = [groupsUrl, `${groupsUrl}&cursor=a%2Bb%3D`];
  assert.deepEqual(calls.filter(({ url }) => url.startsWith("/groups")).map(({ url }) => url), pages);
  assert.deepEqual((await request("/grupos"))[1], result);
  assert.equal(calls.filter(({ url }) => url.startsWith("/groups")).length, 2);
});

test("retries the inbox lookup after a failure and keeps serving cached groups when a refresh fails", async () => {
  const { request } = await adapter();
  let accessStatus = 500;
  let groupsStatus = 200;
  reply = ({ url }) => {
    if (url === "/instance/status") return [200, { instance: account }];
    if (url === "/access/me") return [accessStatus, { inbox_id: "r1" }];
    return [groupsStatus, { groups: [{ id: group }], total: 1 }];
  };
  assert.deepEqual(await request("/grupos"), [200, { grupos: [] }]);
  assert.ok(!calls.some(({ url }) => url === groupsUrl));
  accessStatus = 200;
  assert.equal((await request("/grupos"))[1].grupos.length, 1);
  groupsStatus = 500;
  assert.equal((await request("/grupos?forcar=1"))[1].grupos.length, 1);
});

test("maps full invite URLs and codes, with errors for unavailable invites", async () => {
  const { request } = await adapter();
  const route = `/convite?jid=${encodeURIComponent(group)}`;
  const inviteUrl = "https://chat.whatsapp.com/test-code";
  assert.deepEqual(await request("/convite"), [400, { erro: "WhatsApp desconectado ou JID invalido." }]);
  assert.deepEqual(calls, []);
  for (const key of ["inviteLink", "invite_link", "link", "inviteUrl", "inviteCode", "code"]) {
    reply = ({ url }) => url === "/instance/status"
      ? [200, { status: "online" }]
      : [200, { [key]: key.toLowerCase().endsWith("code") ? "test-code" : inviteUrl }];
    assert.deepEqual(await request(route), [200, { ok: true, link: inviteUrl }]);
    assert.deepEqual(calls.at(-1), {
      method: "GET", url: `/group/invitelink/${encodeURIComponent(group)}`, token: apiToken, body: null,
    });
  }
  reply = ({ url }) => url === "/instance/status" ? [200, { status: "online" }] : [403, {}];
  assert.deepEqual(await request(route), [403, { erro: "Sem permissao de admin para gerar link de convite." }]);
  reply = () => [200, { status: "disconnected" }];
  assert.equal((await request(route))[0], 400);
});

test("sends text, public media URLs and base64 using the upstream payload and message ID", async () => {
  const { request } = await adapter();
  reply = () => [200, { messageid: "sent-id" }];
  const expected = [200, { ok: true, id: "sent-id", instancia: "principal" }];
  const text = "Offer";
  const image = "https://8.8.8.8/image.png";
  const base64 = "data:image/png;base64,aW1hZ2U=";
  assert.deepEqual(await request("/enviar", { body: { destino: "+55 (11) 90000-0001", texto: text } }), expected);
  assert.deepEqual(await request("/enviar", { body: { destino: group, texto: text, imagem_url: image } }), expected);
  assert.deepEqual(await request("/enviar", { body: { destino: group, texto: text, imagem_base64: base64 } }), expected);
  assert.deepEqual(calls, [
    { method: "POST", url: "/send/text", token: apiToken, body: { number: "5511900000001", text } },
    { method: "POST", url: "/send/media", token: apiToken, body: { number: group, type: "image", file: image, text } },
    { method: "POST", url: "/send/media", token: apiToken, body: { number: group, type: "image", file: base64, text } },
  ]);
});

test("rejects incomplete sends and non-principal instances before contacting uazapi", async () => {
  const { request } = await adapter();
  for (const body of [{ destino: group }, { texto: "Offer" }]) {
    assert.deepEqual(await request("/enviar", { body }), [400, { erro: "Informe destino e texto." }]);
  }
  assert.equal((await request("/enviar", { body: { destino: group, texto: "Offer", instancia: "other" } }))[0], 503);
  assert.deepEqual(calls, []);
});

test("falls back to text for private URLs and retries media validation errors exactly once", async () => {
  const { request } = await adapter();
  const body = { destino: group, texto: "Offer" };
  for (const imagem_url of ["http://localhost/a", "http://127.1/a", "https://[::ffff:127.0.0.1]/a", "file:///a"]) {
    reply = () => [200, { id: "text-id" }];
    assert.equal((await request("/enviar", { body: { ...body, imagem_url } }))[0], 200);
    assert.equal(calls.at(-1).url, "/send/text");
  }
  assert.equal(calls.length, 4);
  for (const failure of [400, 415, 422]) {
    const before = calls.length;
    reply = ({ url }) => url === "/send/media" ? [failure, {}] : [200, { id: "text-id" }];
    assert.deepEqual(await request("/enviar", { body: { ...body, imagem_base64: "aW1hZ2U=" } }), [
      200, { ok: true, id: "text-id", instancia: "principal" },
    ]);
    assert.deepEqual(calls.slice(before).map(({ url }) => url), ["/send/media", "/send/text"]);
  }
  const before = calls.length;
  reply = () => [500, { error: "Service unavailable" }];
  const [code, result] = await request("/enviar", { body: { ...body, imagem_base64: "aW1hZ2U=" } });
  assert.equal(code, 503);
  assert.equal(typeof result.erro, "string");
  assert.deepEqual(calls.slice(before).map(({ url }) => url), ["/send/media"]);
});

test("does not follow upstream HTTP redirects", async () => {
  const { request } = await adapter();
  reply = () => [307, {}, { Location: `${upstreamUrl}/unexpected` }];
  assert.equal((await request("/enviar", { body: { destino: group, texto: "Offer" } }))[0], 503);
  assert.deepEqual(calls.map(({ url }) => url), ["/send/text"]);
});

test("enforces request and upstream response size caps", async () => {
  const smallReq = await adapter({ maxRequestBytes: 64 });
  assert.deepEqual(
    await smallReq.request("/enviar", { body: { destino: group, texto: "A".repeat(80) } }),
    [413, { erro: "Corpo muito grande." }],
  );
  assert.deepEqual(calls, []);

  const smallUpstream = await adapter({ maxUpstreamBytes: 64 });
  reply = () => [200, { messageid: "m".repeat(80) }];
  assert.deepEqual(
    await smallUpstream.request("/enviar", { body: { destino: group, texto: "Offer" } }),
    [503, { erro: "Falha no envio pelo WhatsApp." }],
  );
  assert.deepEqual(calls.map(({ url }) => url), ["/send/text"]);
});

function register(request, token, fields = {}) {
  return request("/conectar", { body: { nova: true, nome: "Secondary", token, ...fields } });
}

test("registers instances with per-instance tokens, persists them privately and restores them on restart", async () => {
  let otherServerCalls = 0;
  const otherServer = await listen(createServer((req, res) => {
    otherServerCalls++;
    assert.equal(req.url, "/instance/status");
    assert.equal(req.headers.token, secondToken);
    res.end(JSON.stringify({ instance: { ...account, owner: "5511900000002", token: secondToken } }));
  }));
  const config = { uazapiInstanceToken: undefined, allowLocalServer: true };
  const { request, instanciasFile } = await adapter(config);
  const first = await register(request, apiToken, { nome: "Main" });
  const second = await register(request, secondToken, { uazapi_server: otherServer });
  assert.equal(first[0], 200);
  assert.equal(first[1].instancia.id, "principal");
  assert.equal(second[0], 200);
  const id = second[1].instancia.id;
  assert.match(id, /^wa_[a-z0-9]+$/);
  assert.equal(otherServerCalls, 1);
  assert.deepEqual(calls, [statusCall]);
  assert.equal((await stat(instanciasFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(instanciasFile, "utf8")), [
    { id: "principal", nome: "Main", server: upstreamUrl, token: apiToken },
    { id, nome: "Secondary", server: otherServer, token: secondToken },
  ]);
  const restarted = await adapter({ ...config, uazapiInstanceToken: "env-token-shadowed-by-file", instanciasFile });
  const status = (await restarted.request("/status"))[1];
  assert.equal(status.estado, "conectado");
  assert.equal(status.numero, "5511900000001");
  assert.deepEqual(status.instancias.map(({ id, nome, numero, gerenciada }) => ({ id, nome, numero, gerenciada })), [
    { id: "principal", nome: "Main", numero: "5511900000001", gerenciada: true },
    { id, nome: "Secondary", numero: "5511900000002", gerenciada: true },
  ]);
  assert.deepEqual(calls, [statusCall, statusCall]);
  assert.equal(otherServerCalls, 2);
  assert.doesNotMatch(JSON.stringify([first, second, status]), /token|env-token-shadowed-by-file/i);
});

test("rejects missing tokens and invalid upstream credentials without saving", async () => {
  const { request, instanciasFile } = await adapter({ uazapiInstanceToken: undefined });
  assert.deepEqual(await register(request, "  "), [400, { erro: "Informe o token da instancia uazapi." }]);
  assert.deepEqual(calls, []);
  for (const invalidReply of [[401, {}], [200, { success: false }], [200, { unrelated: true }], [200, { status: "unauthorized" }]]) {
    reply = () => invalidReply;
    assert.deepEqual(await register(request, "rejected-token"), [
      400, { erro: "Token ou servidor uazapi invalido ou inacessivel." },
    ]);
  }
  assert.deepEqual(calls.map(({ token, url }) => [token, url]), Array(4).fill(["rejected-token", "/instance/status"]));
  await assert.rejects(stat(instanciasFile), { code: "ENOENT" });
  assert.deepEqual((await request("/status"))[1].instancias, []);
});

test("blocks private or malformed servers while allowing the exact operator origin", async () => {
  const { request } = await adapter({ allowLocalServer: false });
  for (const uazapi_server of [
    upstreamUrl.replace("127.0.0.1", "localhost"),
    upstreamUrl.replace("127.0.0.1", "localhost.localdomain"),
    "http://127.1:1", "http://[::1]", "ftp://example.com", "invalid",
    `http://user:password@${new URL(upstreamUrl).host}`, `${upstreamUrl}?key=value`, `${upstreamUrl}#fragment`, true,
  ]) {
    assert.deepEqual(await register(request, secondToken, { uazapi_server }), [
      400, { erro: "URL do servidor uazapi invalida ou bloqueada." },
    ]);
  }
  assert.deepEqual(calls, []);
  assert.equal((await register(request, secondToken, { server: upstreamUrl }))[0], 200);
  assert.deepEqual(calls, [{ ...statusCall, token: secondToken }]);
});

test("normalizes QR codes from status and drops them once connected", async () => {
  const { request } = await adapter();
  for (const payload of [
    { instance: { qrcode: rawQr } }, { qrcode: qr }, { qr: rawQr }, { base64: rawQr }, { data: { qrcode: rawQr } },
  ]) {
    reply = () => [200, payload];
    const [, body] = await request("/status?forcar=1");
    assert.equal(body.estado, "aguardando_qr");
    assert.equal(body.qr, qr);
  }
  for (const status of ["qr", "qrcode", "waiting_qr", "pair", "pairing"]) {
    reply = () => [200, { status, qrcode: "https://example.org/qr" }];
    const [, body] = await request("/status?forcar=1");
    assert.equal(body.estado, "aguardando_qr");
    assert.equal(body.qr, null);
  }
  reply = () => [200, { instance: { ...account, qrcode: qr } }];
  assert.equal((await request("/status"))[1].qr, null);
});

test("connects the requested instance and falls back to status when the response has no state", async () => {
  const { request } = await adapter({ statusCacheTtlMs: 5_000 });
  const second = await register(request, secondToken);
  assert.equal(second[0], 200);
  const id = second[1].instancia.id;
  calls.length = 0;
  reply = ({ url }) => url === "/instance/connect" ? [200, { instance: { qrcode: rawQr } }] : [200, { status: "waiting_qr" }];
  const [code, connected] = await request("/conectar", { body: { instancia: id } });
  assert.equal(code, 200);
  assert.equal(connected.estado, "aguardando_qr");
  assert.equal(connected.qr, qr);
  assert.equal(connected.instancia.id, id);
  assert.equal(connected.instancia.qr, qr);
  assert.deepEqual(calls, [{ method: "POST", url: "/instance/connect", token: secondToken, body: {} }]);
  assert.equal((await request("/status"))[1].instancias[1].qr, qr);

  calls.length = 0;
  reply = ({ url }) => url === "/instance/connect" ? [200, { ok: true }] : [200, { instance: account }];
  assert.equal((await request("/conectar", { body: { instancia: id } }))[1].estado, "conectado");
  assert.deepEqual(calls.map(({ url, token }) => [url, token]), [
    ["/instance/connect", secondToken], ["/instance/status", secondToken],
  ]);
  reply = ({ url }) => url === "/instance/connect"
    ? [200, { status: "pairing" }] : [200, { instance: { status: "pairing", qrcode: rawQr } }];
  assert.equal((await request("/conectar", { body: { instancia: id } }))[1].qr, qr);
  assert.deepEqual(await request("/conectar", { body: { instancia: "unknown" } }), [
    404, { erro: "Instancia nao encontrada." },
  ]);
  reply = () => [500, {}];
  assert.deepEqual(await request("/conectar", { body: {} }), [
    503, { erro: "Nao foi possivel conectar esta instancia na uazapi." },
  ]);
});

test("registration attempts pairing for a disconnected instance and keeps valid credentials when pairing fails", async () => {
  const { request } = await adapter({ uazapiInstanceToken: undefined, statusCacheTtlMs: 5_000 });
  reply = ({ url }) => url === "/instance/status" ? [200, { status: "disconnected" }] : [200, { base64: rawQr }];
  const [code, connected] = await register(request, apiToken);
  assert.equal(code, 200);
  assert.equal(connected.estado, "aguardando_qr");
  assert.equal(connected.qr, qr);
  assert.equal((await request("/status"))[1].qr, qr);
  assert.deepEqual(calls.map(({ url }) => url), ["/instance/status", "/instance/connect"]);

  reply = ({ url, token }) => url === "/instance/status"
    ? [200, token === secondToken ? { instance: account } : { status: "disconnected" }]
    : [500, {}];
  const second = await register(request, secondToken);
  assert.equal(second[0], 200);
  const status = (await request("/status"))[1];
  assert.equal(status.estado, "conectado");
  assert.equal(status.qr, null);
  assert.equal(status.numero, "5511900000001");
  const added = await register(request, "third-fake-token", { nome: "Third" });
  assert.equal(added[0], 200);
  assert.equal(added[1].estado, "desconectado");
  assert.equal((await request("/status"))[1].instancias.length, 3);
});

test("disconnects only the requested instance, clears its cache and keeps it registered for reconnect", async () => {
  const { request } = await adapter({ statusCacheTtlMs: 5_000 });
  const second = await register(request, secondToken);
  const id = second[1].instancia?.id;
  assert.ok(id);
  reply = ({ url }) => {
    if (url === "/access/me") return [200, { inbox_id: "r1" }];
    if (url === groupsUrl) return [200, { groups: [{ id: group }], total: 1 }];
    if (url === "/instance/disconnect") return [200, { ok: true }];
    if (url === "/instance/connect") return [200, { qrcode: rawQr }];
    return [200, { instance: account }];
  };
  assert.equal((await request("/grupos"))[1].grupos.length, 1);
  calls.length = 0;
  assert.deepEqual(await request("/desconectar", { body: { instancia: id } }), [200, { ok: true, instancia: id, qr: null }]);
  assert.deepEqual(await request("/desconectar", { body: { instancia: "unknown" } }), [
    404, { erro: "Instancia nao encontrada." },
  ]);
  const [, status] = await request("/status");
  assert.equal(status.instancias[0].estado, "conectado");
  assert.deepEqual(status.instancias[1], {
    id, nome: "Secondary", estado: "desconectado", qr: null, numero: null, grupos_count: 0, ultima_queda: "",
    gerenciada: true,
  });
  assert.deepEqual(await request(`/grupos?instancia=${id}`), [200, { grupos: [] }]);
  assert.deepEqual(calls, [{ method: "POST", url: "/instance/disconnect", token: secondToken, body: {} }]);
  assert.equal((await request("/conectar", { body: { instancia: id } }))[1].qr, qr);
});

test("unlinks file-backed instances locally and refuses to unlink the environment instance", async () => {
  const { request, instanciasFile } = await adapter();
  const second = await register(request, secondToken);
  const id = second[1].instancia?.id;
  assert.ok(id);
  calls.length = 0;
  assert.deepEqual(await request("/remover", { body: { instancia: "principal" } }), [
    400, { erro: "Esta instancia vem do .env; remova UAZAPI_INSTANCE_TOKEN no ambiente." },
  ]);
  assert.deepEqual(await request("/remover", { body: { instancia: id } }), [200, { ok: true, instancia: id }]);
  assert.deepEqual(await request("/remover", { body: { instancia: id } }), [404, { erro: "Instancia nao encontrada." }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(JSON.parse(await readFile(instanciasFile, "utf8")), []);
  assert.equal((await stat(instanciasFile)).mode & 0o777, 0o600);
  const restarted = await adapter({ instanciasFile });
  assert.deepEqual((await restarted.request("/status"))[1].instancias.map(({ id }) => id), ["principal"]);
});

test("refreshes status concurrently and keeps slow instances within the panel deadline", async () => {
  const { request } = await adapter({ statusCacheTtlMs: 5_000 });
  const second = await register(request, secondToken);
  assert.equal(second[0], 200);
  calls.length = 0;
  reply = async ({ token }) => {
    await delay(token === apiToken ? 600 : 50);
    return [200, { instance: account }];
  };
  const requests = await Promise.all([
    request("/status?forcar=1", { signal: AbortSignal.timeout(550) }),
    request("/status?forcar=1", { signal: AbortSignal.timeout(550) }),
  ]);
  for (const [code, status] of requests) {
    assert.equal(code, 200);
    assert.deepEqual(status.instancias.map(({ estado }) => estado), ["desconectado", "conectado"]);
    assert.equal(status.estado, "conectado");
  }
  await delay(225);
  assert.deepEqual(calls, [statusCall, { ...statusCall, token: secondToken }]);
  assert.equal((await request("/status"))[1].instancias[0].estado, "conectado");
});

test("routes groups, invites and sends by instance with separate caches", async () => {
  const { request } = await adapter({ statusCacheTtlMs: 5_000 });
  const second = await register(request, secondToken);
  const id = second[1].instancia?.id;
  assert.ok(id);
  reply = async ({ url, token }) => {
    const secondary = token === secondToken;
    if (url === "/instance/status") return [200, { instance: { ...account, owner: secondary ? "5511900000002" : account.owner } }];
    if (url === "/access/me") return [200, { inbox_id: secondary ? "r2" : "r1" }];
    if (url === groupsUrl) {
      await delay(30);
      return [200, { groups: [{ id: group }, { id: secondary ? "2@g.us" : group }], total: 2 }];
    }
    if (url.startsWith("/group/invitelink/")) return [200, { code: secondary ? "second" : "first" }];
    if (url === "/send/text") return [200, { id: secondary ? "second-message" : "first-message" }];
    return [404, {}];
  };

  assert.deepEqual((await request(`/grupos?instancia=${id}&forcar=1`))[1].grupos.map(({ jid, instancia, instancia_nome, numero }) => [jid, instancia, instancia_nome, numero]), [
    [group, id, "Secondary", "5511900000002"], ["2@g.us", id, "Secondary", "5511900000002"],
  ]);
  assert.equal((await request("/espelho", { body: { grupos: [group] } }))[0], 200);
  const [defaultGroups, allGroups] = await Promise.all([
    request("/grupos?forcar=1"), request("/grupos?instancia=todas&forcar=1"),
  ]);
  assert.deepEqual(defaultGroups[1].grupos.map(({ jid, instancia }) => [jid, instancia]), [
    [group, "principal"], ["2@g.us", id],
  ]);
  assert.deepEqual(allGroups[1].grupos.map(({ jid, instancia, espelhando }) => [jid, instancia, espelhando]), [
    [group, "principal", true], [group, id, true], ["2@g.us", id, false],
  ]);
  assert.deepEqual(calls.filter(({ url }) => url === groupsUrl).map(({ token, inboxid }) => [token, inboxid]).sort(), [
    [secondToken, "r2"], [secondToken, "r2"], [apiToken, "r1"],
  ]);
  assert.deepEqual((await request("/status"))[1].instancias.map(({ grupos_count }) => grupos_count), [1, 2]);

  assert.deepEqual(await request(`/convite?jid=${group}&instancia=${id}`), [200, { ok: true, link: "https://chat.whatsapp.com/second" }]);
  assert.deepEqual(await request(`/convite?jid=${group}`), [200, { ok: true, link: "https://chat.whatsapp.com/first" }]);
  const body = { destino: group, texto: "Offer" };
  assert.deepEqual(await request("/enviar", { body: { ...body, instancia: id } }), [200, { ok: true, id: "second-message", instancia: id }]);
  assert.deepEqual(await request("/enviar", { body }), [200, { ok: true, id: "first-message", instancia: "principal" }]);

  reply = ({ token }) => [200, { status: token === secondToken ? "disconnected" : "connected" }];
  await request("/status?forcar=1");
  calls.length = 0;
  assert.deepEqual(await request("/enviar", { body: { ...body, instancia: id } }), [
    503, { erro: 'O WhatsApp "Secondary" desse grupo esta desconectado. Reconecte em Conexoes.' },
  ]);
  assert.equal((await request(`/convite?jid=${group}&instancia=${id}`))[0], 400);
  assert.deepEqual(calls, []);
});

test("rejects unsafe QR data URLs, duplicate token registrations, and defaults disconnect to first instance", async () => {
  const { request } = await adapter({ uazapiInstanceToken: "" });

  reply = () => [200, { status: "waiting_qr", qrcode: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }];
  const regSvg = await register(request, secondToken, { nome: "Chip".repeat(30) });
  assert.equal(regSvg[0], 200);
  assert.equal(regSvg[1].qr, null);
  assert.equal(regSvg[1].instancia.nome.length, 80);

  reply = () => [200, { status: "waiting_qr", qrcode: "javascript:alert(1)" }];
  const connJs = await request("/conectar", { body: { instancia: regSvg[1].instancia.id } });
  assert.equal(connJs[0], 200);
  assert.equal(connJs[1].qr, null);

  assert.deepEqual(await register(request, secondToken, { nome: "Duplicate" }), [
    409, { erro: "Esta instancia uazapi ja esta cadastrada." },
  ]);

  assert.deepEqual(await request("/remover", { body: { instancia: regSvg[1].instancia.id } }), [
    200, { ok: true, instancia: regSvg[1].instancia.id },
  ]);

  // Register via principal-less path? Ensure first non-principal ID falls back cleanly on /desconectar {}
  await register(request, apiToken, { nome: "Primary" });
  reply = () => [200, { status: "connected", instance: account }];
  const second = await register(request, secondToken, { nome: "Secondary" });
  await request("/remover", { body: { instancia: "principal" } });
  calls.length = 0;
  reply = () => [200, { ok: true }];
  assert.deepEqual(await request("/desconectar", { body: {} }), [
    200, { ok: true, instancia: second[1].instancia.id, qr: null },
  ]);
  assert.deepEqual(calls, [{ method: "POST", url: "/instance/disconnect", token: secondToken, body: {} }]);
});
