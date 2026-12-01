#!/usr/bin/env bash
# check-factory-contract.sh — pi-cluster's side of the software factory contract
# (docs/adr/010-factory-extraction.md). The factory lives in mtgibbs/fabro-factory; pi-cluster reads it
# ONLY through the pinned copy in clusters/pi-k3s/n8n/workflows/vendor/factory-contract/.
#
# Flux image automation deploys new intake versions on its own, so the deployed version can be newer
# than the pinned copy. This checks they are COMPATIBLE, against the contract the deployed version
# shipped with (fetched from the tag intake-v<deployed version>):
#
#   1. the request schema is identical (n8n builds requests the deployed intake accepts)
#   2. every target the n8n nodes route to is still there and still accepts the same resources
#   3. every model alias and Fabro environment the DEPLOYED factory needs is configured here
#
# A failure means a breaking factory release: update the pinned copy (scripts/vendor-factory-contract.sh
# <version>) and whatever it breaks, in one PR. Needs network (raw.githubusercontent.com).
# The n8n nodes themselves are checked against the pinned copy by
# clusters/pi-k3s/n8n/workflows/test/factory-intake.test.js. Exit 0 = compatible.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

V=clusters/pi-k3s/n8n/workflows/vendor/factory-contract
DEPLOY=clusters/pi-k3s/fabro/intake/deployment.yaml
SETTINGS=clusters/pi-k3s/fabro/server/settings.toml
FABRO_KUST=clusters/pi-k3s/fabro/server/kustomization.yaml
REPO=mtgibbs/fabro-factory
fail=0
bad() { echo "FAIL $*"; fail=1; }
pass() { echo "PASS $*"; }

for f in VERSION targets.json models.json request.schema.json; do
  [ -f "$V/$f" ] || { bad "pinned contract missing $V/$f"; exit 1; }
done
pinned=$(tr -d '[:space:]' < "$V/VERSION")
deployed=$(sed -nE 's#.*image: ghcr\.io/mtgibbs/fabro-factory/intake:([0-9]+\.[0-9]+\.[0-9]+).*#\1#p' "$DEPLOY" | head -1)
[ -n "$deployed" ] || { bad "no ghcr.io/mtgibbs/fabro-factory/intake:<version> image in $DEPLOY"; exit 1; }
echo "pinned contract $pinned · deployed intake $deployed"

D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
if [ "$pinned" = "$deployed" ]; then
  cp "$V"/{targets.json,models.json,request.schema.json} "$D"/
else
  for f in targets.json models.json request.schema.json; do
    curl -fsSL --retry 2 "https://raw.githubusercontent.com/$REPO/intake-v$deployed/factory/contract/$f" -o "$D/$f" \
      || { bad "could not fetch $f for intake-v$deployed from $REPO (fail-closed)"; exit 1; }
  done
fi

# 1. Same request schema.
if cmp -s "$V/request.schema.json" "$D/request.schema.json"; then pass "request schema unchanged"
else bad "request schema changed in $deployed — n8n may build requests the intake rejects; re-pin and update the nodes"; fi

# 2. Every routed target still present and accepting the same resources.
python3 - "$V/targets.json" "$D/targets.json" <<'EOF' || fail=1
import json, sys
pinned = {t["name"]: t for t in json.load(open(sys.argv[1]))}
live = {t["name"]: t for t in json.load(open(sys.argv[2]))}
bad = 0
for name, t in pinned.items():
    if not t["accepts"]:
        continue
    d = live.get(name)
    if d is None:
        print(f"FAIL target {name} (routed by n8n) is gone in the deployed factory"); bad = 1
    elif d["accepts"] != t["accepts"]:
        print(f"FAIL target {name} accepts {d['accepts']} now, n8n routes {t['accepts']}"); bad = 1
    elif not set(o for o in d["origins"]) >= set(o for o in t["origins"]):
        print(f"FAIL target {name} dropped origins {sorted(set(t['origins']) - set(d['origins']))}"); bad = 1
    else:
        print(f"PASS target {name} still accepts what n8n routes")
sys.exit(bad)
EOF

# 3. The deployed factory's models and environments are configured in Fabro.
for a in $(python3 -c 'import json,sys;print("\n".join(json.load(open(sys.argv[1]))["aliases"]))' "$D/models.json"); do
  if grep -qF "[llm.providers.litellm.models.\"$a\"]" "$SETTINGS"; then pass "model $a is configured in Fabro"
  else bad "model alias $a (used by the deployed factory) has no [llm.providers.litellm.models.\"$a\"] in $SETTINGS"; fi
done
for e in $(python3 -c 'import json,sys;print("\n".join(sorted(set(json.load(open(sys.argv[1]))["environments"].values()))))' "$D/models.json"); do
  f="clusters/pi-k3s/fabro/server/environment-$e.json"
  if [ -f "$f" ] && grep -qF "environment-$e.json" "$FABRO_KUST"; then pass "environment $e is defined and loaded"
  else bad "environment $e (named by the deployed factory) needs $f listed in $FABRO_KUST"; fi
done

[ "$fail" = 0 ] && echo "factory contract: compatible" || echo "factory contract: INCOMPATIBLE"
exit "$fail"
