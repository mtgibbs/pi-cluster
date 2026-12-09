#!/usr/bin/env bash
# Unit-test the ESO PrometheusRule with promtool (prom/prometheus image). Positive AND negative controls:
# see scripts/prometheus-tests/external-secrets.test.yaml. Needs docker and python3 + pyyaml.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
python3 - "$work/rules.yaml" <<'PY'
import sys, yaml
d = yaml.safe_load(open("clusters/pi-k3s/monitoring/prometheusrule-external-secrets.yaml"))
groups = d["spec"]["groups"]
for g in groups:
    for r in g["rules"]:
        r.pop("annotations", None)   # long prose; the tests assert expr/for/labels only
yaml.safe_dump({"groups": groups}, open(sys.argv[1], "w"))
PY
cp scripts/prometheus-tests/external-secrets.test.yaml "$work/test.yaml"
chmod -R a+rX "$work"   # mktemp -d is 0700; the container runs as nobody
docker run --rm --entrypoint promtool -v "$work:/work" prom/prometheus:v2.55.1 test rules /work/test.yaml
