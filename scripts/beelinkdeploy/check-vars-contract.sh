#!/usr/bin/env bash
# The two lists that must agree (design §4.2: "two lists that must agree, and nothing checking" is exactly how
# deploy vars rot): the ExternalSecret keys vs policy/required_vars. Optionally also vs the VARS table in
# beelink-ansible's scripts/deploy-ai-stack.sh:   check-vars-contract.sh [path/to/deploy-ai-stack.sh]
set -euo pipefail
D="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../clusters/pi-k3s/beelink-deploy" && pwd)"
es=$(grep -hE '^    - secretKey:' "$D/external-secret-vars.yaml" "$D/external-secret-vars-agent.yaml" | awk '{print $3}' | sort)
req=$(grep -vE '^[[:space:]]*(#|$)' "$D/policy/required_vars" | sort)
fail=0
if [ "$es" != "$req" ]; then echo "ExternalSecret keys != policy/required_vars:" >&2; diff <(echo "$es") <(echo "$req") >&2 || true; fail=1; fi
if [ "$(echo "$es" | wc -l | tr -d ' ')" != 29 ]; then echo "expected 29 keys (28 op:// vars + QNAP key), got $(echo "$es" | wc -l)" >&2; fail=1; fi
if [ -n "${1:-}" ]; then
  src=$(grep -E '^  "[a-z_0-9]+=op://' "$1" | sed -E 's/^  "([a-z_0-9]+)=op:\/\/([^/]+)\/([^/]+)\/(.*)"$/\1 \2 \3\/\4/')
  while read -r var vault ref; do
    store=onepassword; [ "$vault" = homelab-agent ] && store=onepassword-homelab-agent
    f="$D/external-secret-vars.yaml"; [ "$store" != onepassword ] && f="$D/external-secret-vars-agent.yaml"
    grep -A2 "secretKey: $var\$" "$f" | grep -qF "key: $ref" || { echo "mismatch: $var -> $vault/$ref" >&2; fail=1; }
  done <<<"$src"
fi
[ "$fail" = 0 ] && echo "vars contract OK (29 keys)"
exit "$fail"
