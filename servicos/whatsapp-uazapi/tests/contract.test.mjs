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
const internalToken = "fake-internal-token";
const group = "120363001@g.us";
const account = {
  status: "connected",
  name: "Offers",
  owner: "5511900000001:2@s.whatsapp.net",
  lastDisconnect: "2026-12-01T11:00:00Z",
};
const statusCall = { method: "GET", url: "/instance/status", token: apiToken, body: null };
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
  const { server, warmStatus } = createAdapterServer({
    whatsappToken: internalToken,
    uazapiServer: upstreamUrl,
    uazapiInstanceToken: apiToken,
    statusCacheTtlMs: 0,
    ...overrides,
    espelhoFile,
  });
  const base = await listen(server);
  return {
    espelhoFile,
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
  assert.equal(loadConfigFromEnv({ ...env, WHATSAPP_TOKEN: " " }).whatsappToken, "internal");

  const secret = readInternalSecret({ PEGA_DADOS_DIR });
  const secretFile = path.join(PEGA_DADOS_DIR, "segredo-interno");
  assert.match(secret, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(secretFile, "utf8"), secret);
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.equal(loadConfigFromEnv({ PEGA_DADOS_DIR }).whatsappToken, secret);
  assert.equal(loadConfigFromEnv({ WHATSAPP_TOKEN: "panel" }).espelhoFile, path.resolve(".espelho.json"));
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
    assert.deepEqual(await request("/grupos"), [200, { grupos: [] }]);
    assert.equal((await request("/enviar", { body: { destino: group, texto: "Offer" } }))[0], 503);
  }
  assert.deepEqual(calls, []);
});

test("connection actions return the principal instance without connecting or disconnecting", async () => {
  const { request } = await adapter();
  const [code, connect] = await request("/conectar", { body: { nova: true, nome: "Ignored" } });
  assert.equal(code, 200);
  assert.equal(connect.ok, true);
  assert.equal(connect.qr, null);
  assert.equal(connect.instancia.id, "principal");
  assert.deepEqual(await request("/desconectar", { body: {} }), [200, {
    ok: true, instancia: "principal", qr: null,
  }]);
  assert.deepEqual(calls, []);
});

test("maps and sorts groups, caches the list, and reflects saved mirrors on cached results", async () => {
  const { request, espelhoFile } = await adapter();
  reply = ({ url }) => url === "/instance/status"
    ? [200, { instance: account }]
    : [200, { groups: [
      { JID: group, Name: "Offers", Participants: 30 },
      { JID: "2@g.us", Name: "Owned", OwnerJID: "551100000001@s.whatsapp.net", Participants: 2 },
      { JID: "3@g.us", Name: "Admin", IsAdmin: true, participants: [{}, {}, {}] },
    ] }];
  assert.deepEqual(await request("/grupos?instancia=unknown"), [200, { grupos: [] }]);
  assert.deepEqual(calls, []);

  const [code, body] = await request("/grupos?instancia=principal");
  assert.equal(code, 200);
  const instance = { instancia: "principal", instancia_nome: "Offers", numero: "5511900000001" };
  assert.deepEqual(body.grupos, [
    { jid: "3@g.us", nome: "Admin", participantes: 3, espelhando: false, souAdmin: true, ...instance },
    { jid: "2@g.us", nome: "Owned", participantes: 2, espelhando: false, souAdmin: true, ...instance },
    { jid: group, nome: "Offers", participantes: 30, espelhando: false, souAdmin: false, ...instance },
  ]);
  const groupCall = { method: "POST", url: "/group/list", token: apiToken, body: { noParticipants: true } };
  assert.deepEqual(calls, [statusCall, groupCall]);

  assert.deepEqual(await request("/espelho", { body: { grupos: [group, ` ${group} `, "", 3] } }), [200, {
    ok: true, grupos_espelhados: [group], importadas_historico: 0,
  }]);
  assert.deepEqual((await request("/status"))[1].grupos_espelhados, [group]);
  assert.equal((await request("/status"))[1].instancias[0].grupos_count, 3);
  assert.equal((await request("/grupos?instancia=todas"))[1].grupos[2].espelhando, true);
  assert.deepEqual(calls.filter(({ url }) => url === "/group/list"), [groupCall]);
  await request("/grupos?forcar=1");
  assert.deepEqual(calls.filter(({ url }) => url === "/group/list"), [groupCall, groupCall]);

  const restarted = await adapter({ espelhoFile });
  assert.deepEqual((await restarted.request("/status"))[1].grupos_espelhados, [group]);
  reply = () => [200, { status: "disconnected" }];
  assert.deepEqual(await request("/grupos"), [200, { grupos: [] }]);
});

test("combines all upstream group pages before sorting and caching", async () => {
  const { request } = await adapter();
  reply = ({ url, body }) => {
    if (url === "/instance/status") return [200, { instance: account }];
    if (body.offset === 50) return [200, {
      groups: [{ JID: "2@g.us", Name: "Admin", OwnerIsAdmin: true, Participants: null, ParticipantCount: 42 }],
      pagination: { hasMore: false },
    }];
    return [200, { groups: [{ JID: group }], pagination: { hasMore: true, nextOffset: 50 } }];
  };
  const [code, result] = await request("/grupos");
  assert.equal(code, 200);
  assert.deepEqual(result.grupos.map(({ jid, souAdmin, participantes }) => [jid, souAdmin, participantes]), [
    ["2@g.us", true, 42], [group, false, 0],
  ]);
  assert.deepEqual(calls.filter(({ url }) => url === "/group/list").map(({ body }) => body), [
    { noParticipants: true }, { noParticipants: true, offset: 50 },
  ]);
  assert.deepEqual((await request("/grupos"))[1], result);
  assert.equal(calls.filter(({ url }) => url === "/group/list").length, 2);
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
