import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// Resolve extensionless relative imports (e.g., "./db") to ".ts" for Node strip-types.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

// Create an isolated temporary data directory before importing db-backed modules.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pega-shopee-subid-"));
const prevDadosDir = process.env.PEGA_DADOS_DIR;
process.env.PEGA_DADOS_DIR = tmpDir;

const { subIdDoDestino, limparSubId } = await import("../src/lib/rastreio-link.ts");
const { gerarLinkCurtoShopee, salvarCredenciaisShopee } = await import("../src/lib/shopee-api.ts");
const {
  salvarRastreio,
  linkDoDestino,
  sincronizarVendas,
  vendasDesde,
  agruparVendasPorSubId,
} = await import("../src/lib/rastreio.ts");

const originalFetch = globalThis.fetch;
let prevSubIdEnv;

beforeEach(() => {
  prevSubIdEnv = process.env.PEGA_SUBID_CONVENCAO;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevSubIdEnv === undefined) {
    delete process.env.PEGA_SUBID_CONVENCAO;
  } else {
    process.env.PEGA_SUBID_CONVENCAO = prevSubIdEnv;
  }
});

after(() => {
  globalThis.fetch = originalFetch;
  if (prevDadosDir === undefined) {
    delete process.env.PEGA_DADOS_DIR;
  } else {
    process.env.PEGA_DADOS_DIR = prevDadosDir;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Sub-ID convention enabled (PEGA_SUBID_CONVENCAO=1): grp_<slug>, bio, and underscore preservation", () => {
  process.env.PEGA_SUBID_CONVENCAO = "1";
  assert.equal(subIdDoDestino("120363000000000000@g.us", "Achadinhos Shopee"), "grp_achadinhos_shopee");
  assert.equal(subIdDoDestino("bio", "Link na bio"), "bio");
  assert.equal(limparSubId("grp_achadinhos-01!"), "grp_achadinhos01");
  assert.equal(limparSubId("reel_042"), "reel_042");
  assert.equal(limparSubId("bio"), "bio");
});

test("Sub-ID convention disabled: upstream behavior unchanged (wa prefix and underscore stripped)", () => {
  delete process.env.PEGA_SUBID_CONVENCAO;
  assert.equal(subIdDoDestino("120363000000000000@g.us", "Achadinhos Shopee"), "waachadinhosshopee");
  assert.equal(limparSubId("grp_achadinhos-01!"), "grpachadinhos01");
  assert.equal(limparSubId("reel_042"), "reel042");
});

test("gerarLinkCurtoShopee preserves grp_achadinhos in subIds and enforces at most 5 subIds", async () => {
  process.env.PEGA_SUBID_CONVENCAO = "1";
  let capturedQuery = "";

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    assert.equal(url, "https://open-api.affiliate.shopee.com.br/graphql");
    const body = JSON.parse(String(init?.body || "{}"));
    capturedQuery = body.query || "";
    return new Response(
      JSON.stringify({
        data: { generateShortLink: { shortLink: "https://s.shopee.com.br/short123" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const res = await gerarLinkCurtoShopee(
    "https://shopee.com.br/Produto-Teste-i.100.200",
    { appId: "test-app", secret: "test-secret" },
    ["pegaoferta", "grp_achadinhos", "sub_3", "sub_4", "sub_5", "sub_6_extra"]
  );

  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.link, "https://s.shopee.com.br/short123");

  const match = /subIds:(\[[^\]]*\])/.exec(capturedQuery);
  assert.ok(match, "Expected subIds array in GraphQL query");
  const sentSubIds = JSON.parse(match[1]);
  assert.equal(sentSubIds.length, 5);
  assert.ok(sentSubIds.includes("grp_achadinhos"));
  assert.ok(!sentSubIds.includes("sub_6_extra"));
});

test("linkDoDestino resolves direct and shortened Shopee links without fetching shopee.com.br", async () => {
  process.env.PEGA_SUBID_CONVENCAO = "1";
  salvarCredenciaisShopee("test-app", "test-secret");

  const groupJid = "120363000000000001@g.us";
  const saveErr = salvarRastreio(groupJid, { subid: "grp_achadinhos" });
  assert.equal(saveErr, null);

  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    assert.equal(url, "https://open-api.affiliate.shopee.com.br/graphql", `Unexpected HTTP request to ${url}`);
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push(body.query || "");
    const idx = calls.length;
    return new Response(
      JSON.stringify({
        data: { generateShortLink: { shortLink: `https://s.shopee.com.br/generated${idx}` } },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  // Case 1: direct shopee.com.br url_afiliado with tracking params
  const linkDirect = await linkDoDestino(
    {
      id: "offer-direct",
      loja: "shopee",
      url_afiliado: "https://shopee.com.br/Fone-Bluetooth-i.111.222?utm_source=an_1&sp_atk=abc&keep=1",
    },
    groupJid,
    "Achadinhos"
  );
  assert.equal(linkDirect, "https://s.shopee.com.br/generated1");

  // Case 2: s.shopee.com.br url_afiliado with url_original set to product URL
  const linkShortWithOriginal = await linkDoDestino(
    {
      id: "offer-short",
      loja: "shopee",
      url_afiliado: "https://s.shopee.com.br/existing999",
      url_original: "https://shopee.com.br/Smartwatch-i.333.444?af_siteid=99&xptdk=xyz&mmp_pid=1",
    },
    groupJid,
    "Achadinhos"
  );
  assert.equal(linkShortWithOriginal, "https://s.shopee.com.br/generated2");

  assert.equal(calls.length, 2);
  for (const query of calls) {
    const subMatch = /subIds:(\[[^\]]*\])/.exec(query);
    assert.ok(subMatch, "Expected subIds in GraphQL mutation");
    assert.ok(JSON.parse(subMatch[1]).includes("grp_achadinhos"));
    assert.ok(!query.includes("utm_source") && !query.includes("sp_atk") && !query.includes("xptdk"));
  }
  assert.ok(calls[0].includes("keep=1"));
});

test("sincronizarVendas persists utmContent Sub-IDs and agruparVendasPorSubId aggregates conversions", async () => {
  process.env.PEGA_SUBID_CONVENCAO = "1";
  salvarCredenciaisShopee("test-app", "test-secret");

  const nowSec = Math.floor(Date.now() / 1000);
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    assert.equal(url, "https://open-api.affiliate.shopee.com.br/graphql");
    return new Response(
      JSON.stringify({
        data: {
          conversionReport: {
            nodes: [
              {
                conversionId: "conv-1",
                purchaseTime: nowSec - 120,
                totalCommission: "12.50",
                utmContent: "pegaoferta-grp_achadinhos---",
                orders: [
                  {
                    orderId: "ord-1",
                    orderStatus: "COMPLETED",
                    items: [{ itemName: "Fone TWS", itemPrice: "100.00", qty: 1 }],
                  },
                ],
              },
              {
                conversionId: "conv-2",
                purchaseTime: nowSec - 60,
                totalCommission: "7.50",
                utmContent: "pegaoferta-grp_achadinhos---",
                orders: [
                  {
                    orderId: "ord-2",
                    orderStatus: "PENDING",
                    items: [{ itemName: "Cabo USB-C", itemPrice: "25.00", qty: 2 }],
                  },
                ],
              },
              {
                conversionId: "conv-3",
                purchaseTime: nowSec - 30,
                totalCommission: "18.00",
                utmContent: "reel_042----",
                orders: [
                  {
                    orderId: "ord-3",
                    orderStatus: "COMPLETED",
                    items: [{ itemName: "Luminaria LED", itemPrice: "90.00", qty: 2 }],
                  },
                ],
              },
              {
                conversionId: "conv-4",
                purchaseTime: nowSec - 10,
                totalCommission: "5.00",
                utmContent: "bio----",
                orders: [
                  {
                    orderId: "ord-4",
                    orderStatus: "COMPLETED",
                    items: [{ itemName: "Suporte Celular", itemPrice: "40.00", qty: 1 }],
                  },
                ],
              },
            ],
            pageInfo: { hasNextPage: false, scrollId: "" },
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const sync = await sincronizarVendas(new Set(["grp_achadinhos", "bio"]));
  assert.equal(sync.shopee.ok, true);
  assert.equal(sync.shopee.vendas, 4);

  const since = new Date(Date.now() - 86_400_000).toISOString();
  const vendas = vendasDesde(since);
  const byId = new Map(vendas.map((v) => [v.id, v]));
  assert.equal(byId.get("shopee:conv-1")?.subid, "grp_achadinhos");
  assert.equal(byId.get("shopee:conv-2")?.subid, "grp_achadinhos");
  assert.equal(byId.get("shopee:conv-3")?.subid, "reel_042");
  assert.equal(byId.get("shopee:conv-4")?.subid, "bio");

  const grouped = agruparVendasPorSubId(vendas);
  assert.deepEqual(
    grouped.map((g) => ({ subid: g.subid, vendas: g.vendas, valor: g.valor, comissao: g.comissao })),
    [
      { subid: "grp_achadinhos", vendas: 2, valor: 150, comissao: 20 },
      { subid: "reel_042", vendas: 1, valor: 180, comissao: 18 },
      { subid: "bio", vendas: 1, valor: 40, comissao: 5 },
    ]
  );
});

test("Sub-ID convention handles 40-char truncation without trailing underscore and emoji-only names", async () => {
  process.env.PEGA_SUBID_CONVENCAO = "1";

  const longName = "Grupo de Ofertas Relampago do Brasi e mais";
  const generated = subIdDoDestino("120363000000000010@g.us", longName);
  assert.equal(generated, "grp_grupo_de_ofertas_relampago_do_brasi");
  assert.equal(generated, limparSubId(generated));
  assert.ok(!generated.endsWith("_"));

  assert.equal(subIdDoDestino("120363000000000011@g.us", "🔥🔥🔥"), "grp_120363000000000011");
  assert.equal(subIdDoDestino("120363000000000012@g.us", "🔥🔥🔥"), "grp_120363000000000012");

  const tailTrimmed = limparSubId(`grp_${"a".repeat(35)}_tail`);
  assert.equal(tailTrimmed, `grp_${"a".repeat(35)}`);

  let capturedQuery = "";
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    capturedQuery = body.query || "";
    return new Response(
      JSON.stringify({
        data: { generateShortLink: { shortLink: "https://s.shopee.com.br/longname1" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const res = await gerarLinkCurtoShopee(
    "https://shopee.com.br/Produto-Longo-i.555.666",
    { appId: "test-app", secret: "test-secret" },
    ["pegaoferta", generated]
  );
  assert.equal(res.ok, true);
  const match = /subIds:(\[[^\]]*\])/.exec(capturedQuery);
  assert.ok(match, "Expected subIds array in GraphQL query");
  const sentSubIds = JSON.parse(match[1]);
  assert.deepEqual(sentSubIds, ["pegaoferta", generated]);
});
