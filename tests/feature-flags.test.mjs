import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getFeatureFlags,
  isPedagioHidden,
  isSubIdConventionEnabled,
  isUazapiEnabled,
} from "../src/lib/feature-flags.ts";

test("isPedagioHidden is false unless PEGA_OCULTAR_PEDAGIO=1", () => {
  assert.equal(isPedagioHidden({}), false);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: "" }), false);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: "0" }), false);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: "false" }), false);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: "true" }), false);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: "1" }), true);
  assert.equal(isPedagioHidden({ PEGA_OCULTAR_PEDAGIO: " 1 " }), true);
});

test("isSubIdConventionEnabled is false unless PEGA_SUBID_CONVENCAO=1", () => {
  assert.equal(isSubIdConventionEnabled({}), false);
  assert.equal(isSubIdConventionEnabled({ PEGA_SUBID_CONVENCAO: "" }), false);
  assert.equal(isSubIdConventionEnabled({ PEGA_SUBID_CONVENCAO: "0" }), false);
  assert.equal(isSubIdConventionEnabled({ PEGA_SUBID_CONVENCAO: "false" }), false);
  assert.equal(isSubIdConventionEnabled({ PEGA_SUBID_CONVENCAO: "1" }), true);
  assert.equal(isSubIdConventionEnabled({ PEGA_SUBID_CONVENCAO: " 1 " }), true);
});

test("isUazapiEnabled recognizes only the uazapi provider, ignoring case and whitespace", () => {
  for (const value of ["", "baileys", "1", "other"]) {
    assert.equal(isUazapiEnabled({ PEGA_WHATSAPP: value }), false);
  }
  assert.equal(isUazapiEnabled({}), false);
  assert.equal(isUazapiEnabled({ PEGA_WHATSAPP: " UaZapi " }), true);
});

test("getFeatureFlags reflects both independent feature flags", () => {
  assert.deepEqual(getFeatureFlags({}), { hidePedagio: false, whatsappProvider: "baileys" });
  assert.deepEqual(getFeatureFlags({ PEGA_WHATSAPP: "uazapi" }), { hidePedagio: false, whatsappProvider: "uazapi" });
  assert.deepEqual(getFeatureFlags({ PEGA_OCULTAR_PEDAGIO: "1" }), { hidePedagio: true, whatsappProvider: "baileys" });
});
