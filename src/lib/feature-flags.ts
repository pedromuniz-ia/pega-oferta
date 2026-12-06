// Env-driven feature flags. No imports, so `node --test` can load this file directly.

export interface FeatureFlags {
  hidePedagio: boolean;
  whatsappProvider: "baileys" | "uazapi";
}

export function isPedagioHidden(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PEGA_OCULTAR_PEDAGIO || "").trim() === "1";
}

export function isSubIdConventionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PEGA_SUBID_CONVENCAO || "").trim() === "1";
}

export function isUazapiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PEGA_WHATSAPP || "").trim().toLowerCase() === "uazapi";
}

export function getFeatureFlags(env: NodeJS.ProcessEnv = process.env): FeatureFlags {
  return {
    hidePedagio: isPedagioHidden(env),
    whatsappProvider: isUazapiEnabled(env) ? "uazapi" : "baileys",
  };
}
