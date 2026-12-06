# uazapi multi-instance connections

Card C3.5 uses one token per instance. Create each instance in uazapi, then register its individual token in the Pega Oferta Connections panel with `PEGA_WHATSAPP=uazapi`. `UAZAPI_SERVER` supplies the default server URL and `UAZAPI_INSTANCE_TOKEN` optionally provides an environment-managed principal instance. A saved principal takes precedence when both are present.

The adapter stores panel-managed instances in `uazapi-instancias.json` under `PEGA_DADOS_DIR`, or in `.uazapi-instancias.json` in its working directory. It writes the registry atomically with mode `0600`. Unlinking removes the local registration. Disconnecting ends the uazapi session and keeps the registration for future pairing.

The origin configured by the operator via `UAZAPI_SERVER` may use a private address. Other servers must resolve to public addresses unless the operator sets `PEGA_PERMITIR_ENDPOINT_LOCAL=1`.

The contract tests use a local uazapi fixture. The next operational check, when an instance is available, is to pair it from the Connections panel.
