# Factory intake — moved

The software factory, its intake service and this design moved to
[mtgibbs/fabro-factory](https://github.com/mtgibbs/fabro-factory) on 2026-11-30, with history
([ADR-010](../adr/010-factory-extraction.md)). The design is now
[docs/design/factory-intake.md](https://github.com/mtgibbs/fabro-factory/blob/main/docs/design/factory-intake.md)
there.

What stays in pi-cluster is the deployment:

- Fabro: `clusters/pi-k3s/fabro/` (server, models in `server/settings.toml`, environments)
- the intake: `clusters/pi-k3s/fabro/intake/` (image `ghcr.io/mtgibbs/fabro-factory/intake`, rolled by
  Flux image automation)
- the n8n workflows that feed it and report its results: `clusters/pi-k3s/n8n/workflows/`
  (`agent-alert`, `factory-request`, `factory-result`), checked against the pinned contract in
  `clusters/pi-k3s/n8n/workflows/vendor/factory-contract/`
- the import runbook: [docs/agent-sandbox-n8n.md](../agent-sandbox-n8n.md)
