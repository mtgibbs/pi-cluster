# Vendored factory contract

A pinned copy of the software factory's published contract (`factory/contract/` in the factory's repo;
docs/adr/010-factory-extraction.md). pi-cluster's n8n factory nodes and its Fabro config are checked
against THIS copy, never against factory code, so the factory can live in its own repo.

Do not edit by hand. While the factory still lives in this repo, `scripts/check-factory-contract.sh`
requires this copy to equal `factory/contract/` byte for byte; copy it over after
`python3 factory/contract/gen.py`.
