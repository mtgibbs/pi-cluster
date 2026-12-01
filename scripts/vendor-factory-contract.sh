#!/usr/bin/env bash
# vendor-factory-contract.sh <version> — re-pin pi-cluster's copy of the software factory's contract
# to a released version (mtgibbs/fabro-factory, tag intake-v<version>). Use it when
# scripts/check-factory-contract.sh reports a breaking release, then fix what the new contract breaks
# (n8n nodes, Fabro models/environments) in the same PR. docs/adr/010-factory-extraction.md.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
ver=${1:?usage: scripts/vendor-factory-contract.sh <version, e.g. 0.1.4>}
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must be X.Y.Z"; exit 2; }
V=clusters/pi-k3s/n8n/workflows/vendor/factory-contract
base="https://raw.githubusercontent.com/mtgibbs/fabro-factory/intake-v$ver/factory/contract"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/golden"
for f in VERSION targets.json models.json request.schema.json; do curl -fsSL "$base/$f" -o "$tmp/$f"; done
for g in $(curl -fsSL "https://api.github.com/repos/mtgibbs/fabro-factory/contents/factory/contract/golden?ref=intake-v$ver" \
             | python3 -c 'import json,sys;print("\n".join(x["name"] for x in json.load(sys.stdin) if x["name"].endswith(".json")))'); do
  curl -fsSL "$base/golden/$g" -o "$tmp/golden/$g"
done
[ "$(tr -d '[:space:]' < "$tmp/VERSION")" = "$ver" ] || { echo "tag intake-v$ver carries VERSION $(cat "$tmp/VERSION")"; exit 1; }
find "$V" -type f ! -name README.md -delete
cp -R "$tmp"/. "$V"/
echo "pinned factory contract $ver in $V"
