#!/usr/bin/env bash
# check-factory-contract.sh — pi-cluster's side of the software factory contract
# (docs/adr/010-factory-extraction.md). pi-cluster reads the factory ONLY through the vendored copy in
# clusters/pi-k3s/n8n/workflows/vendor/factory-contract/; this checks that copy against what it feeds:
#
#   1. while the factory still lives here: the copy equals factory/contract/, and that is current
#   2. every model alias the factory's profiles use is configured in Fabro's settings.toml
#   3. every Fabro environment the factory's workflows name is defined and loaded by the bootstrap
#
# The n8n nodes themselves are checked against the same copy by
# clusters/pi-k3s/n8n/workflows/test/factory-intake.test.js. Exit 0 = consistent.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

V=clusters/pi-k3s/n8n/workflows/vendor/factory-contract
SETTINGS=clusters/pi-k3s/fabro/server/settings.toml
FABRO_KUST=clusters/pi-k3s/fabro/server/kustomization.yaml
fail=0
bad() { echo "FAIL $*"; fail=1; }
pass() { echo "PASS $*"; }

[ -f "$V/models.json" ] && [ -f "$V/targets.json" ] && [ -f "$V/VERSION" ] || { bad "vendored contract missing under $V"; exit 1; }

# 1. In-tree phase only: the vendored copy is the factory's contract, byte for byte.
if [ -d factory/contract ]; then
  if python3 factory/contract/gen.py --check >/dev/null; then pass "factory/contract is current"
  else bad "factory/contract is stale or its golden examples are invalid — run: python3 factory/contract/gen.py --check"; fi
  for f in VERSION targets.json models.json request.schema.json $(cd factory/contract && ls golden/*.json); do
    if cmp -s "factory/contract/$f" "$V/$f"; then :; else bad "$V/$f differs from factory/contract/$f — copy it over"; fi
  done
  for f in $(cd "$V" && find . -type f ! -name README.md | sed 's#^\./##'); do
    [ -f "factory/contract/$f" ] || bad "$V/$f is not in factory/contract — remove it"
  done
  [ "$fail" = 0 ] && pass "vendored contract equals factory/contract ($(cat "$V/VERSION"))"
fi

# 2. Model aliases -> Fabro's LiteLLM provider entries.
for a in $(python3 -c 'import json,sys;print("\n".join(json.load(open(sys.argv[1]))["aliases"]))' "$V/models.json"); do
  if grep -qF "[llm.providers.litellm.models.\"$a\"]" "$SETTINGS"; then pass "model $a is configured in Fabro"
  else bad "model alias $a (used by a factory profile) has no [llm.providers.litellm.models.\"$a\"] in $SETTINGS"; fi
done

# 3. Environments -> environment-<id>.json, loaded by the bootstrap's ConfigMap.
for e in $(python3 -c 'import json,sys;print("\n".join(sorted(set(json.load(open(sys.argv[1]))["environments"].values()))))' "$V/models.json"); do
  f="clusters/pi-k3s/fabro/server/environment-$e.json"
  if [ -f "$f" ] && grep -qF "environment-$e.json" "$FABRO_KUST"; then pass "environment $e is defined and loaded"
  else bad "environment $e (named by a factory workflow) needs $f listed in $FABRO_KUST"; fi
done

[ "$fail" = 0 ] && echo "factory contract: consistent" || echo "factory contract: INCONSISTENT"
exit "$fail"
