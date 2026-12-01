# Pinned factory contract

A pinned copy of the software factory's published contract (`factory/contract/` in
[mtgibbs/fabro-factory](https://github.com/mtgibbs/fabro-factory), tag `intake-v<VERSION>`;
docs/adr/010-factory-extraction.md). pi-cluster's n8n factory nodes are checked against THIS copy
(`clusters/pi-k3s/n8n/workflows/test/factory-intake.test.js`), never against factory code.

Flux auto-deploys new intake versions, so the deployed version may be newer than this copy.
`scripts/check-factory-contract.sh` checks the two are compatible (same request schema, every routed
target still accepting the same resources, every model and environment configured). When it reports a
breaking release, re-pin and fix what breaks in one PR:

```bash
scripts/vendor-factory-contract.sh <version>
```

Never edit these files by hand.
