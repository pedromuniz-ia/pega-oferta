import { createAdapterServer, loadConfigFromEnv } from "./server.ts";

const host = process.env.WHATSAPP_HOST || "127.0.0.1";
const port = Number(process.env.WHATSAPP_PORT) || 4320;

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return typeof error === "string" ? error : "unknown error";
}

process.on("unhandledRejection", (reason) => {
  console.error(`[pega-oferta/whatsapp-uazapi] unhandled rejection (${describeError(reason)})`);
});
process.on("uncaughtException", (error) => {
  console.error(`[pega-oferta/whatsapp-uazapi] uncaught exception (${describeError(error)})`);
  process.exit(1);
});

const { server, warmStatus } = createAdapterServer(loadConfigFromEnv());
server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`[pega-oferta/whatsapp-uazapi] could not listen on ${host}:${port} (${error.code ?? "unknown error"})`);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`[pega-oferta/whatsapp-uazapi] listening on http://${host}:${port}`);
  void warmStatus();
});
