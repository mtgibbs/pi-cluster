#!/usr/bin/env python3
"""ExternalSecret read budget for the shared 1Password account pool.

Every ESO read of a 1Password-backed secret spends from ONE account-wide pool of 1000 requests per
24h (see reports/op-quota-exhaustion-2026-12-09.md and docs/secrets-map.md). The laptop, agents and
ESO restarts draw on the same pool, so ESO's steady-state demand has to stay well under it. The 1h
refresh pattern has now exhausted it twice (2026-09-01, 2026-12-08).

Steady-state reads per day for one ExternalSecret:
  Periodic (the default):  (keys + 1 store setup) * (86400 / refreshInterval)
  OnChange / CreatedOnce:  0   (reads happen on creation or when the ExternalSecret itself changes)
`dataFrom` counts as one key, so the total is a lower bound.

Exit 1 when the total exceeds BUDGET. Run: python3 scripts/check-eso-budget.py [clusters]
"""
import re
import sys
from pathlib import Path

import yaml

BUDGET = 450  # reads/day for ESO steady state: under half the 1000 pool, the rest is headroom for laptop/agents/restarts
UNITS = {"s": 1, "m": 60, "h": 3600}


def interval_seconds(text) -> int:
    if text is None:
        return 3600  # ESO default
    total = 0
    for n, u in re.findall(r"(\d+)\s*([smh])", str(text)):
        total += int(n) * UNITS[u]
    return total


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else "clusters")
    rows = []
    for path in sorted(root.rglob("*.yaml")):
        try:
            docs = list(yaml.safe_load_all(path.read_text()))
        except yaml.YAMLError:
            continue
        for d in docs:
            if not isinstance(d, dict) or d.get("kind") != "ExternalSecret":
                continue
            spec = d.get("spec") or {}
            keys = len(spec.get("data") or []) + len(spec.get("dataFrom") or [])
            policy = spec.get("refreshPolicy", "Periodic")
            secs = interval_seconds(spec.get("refreshInterval"))
            per_day = 0.0
            if policy == "Periodic" and secs > 0:
                per_day = (keys + 1) * 86400 / secs
            meta = d.get("metadata") or {}
            rows.append((per_day, meta.get("namespace", "?"), meta.get("name", "?"), keys, policy, str(spec.get("refreshInterval", "-"))))

    total = sum(r[0] for r in rows)
    print(f"ExternalSecrets: {len(rows)}   steady-state reads/day: {total:.0f}   budget: {BUDGET}")
    print("top consumers:")
    for per_day, ns, name, keys, policy, interval in sorted(rows, reverse=True)[:8]:
        print(f"  {per_day:6.0f}/day  {ns}/{name}  keys={keys} {policy} {interval}")
    fast = [r for r in rows if r[4] == "Periodic" and 0 < interval_seconds(r[5] if r[5] != "-" else None) < 86400]
    if fast:
        print("refreshing more often than daily:")
        for per_day, ns, name, keys, policy, interval in fast:
            print(f"  {ns}/{name} every {interval}")
    if total > BUDGET:
        print(f"FAIL: {total:.0f} > {BUDGET}. Use refreshPolicy: OnChange for static secrets, or a longer refreshInterval.")
        return 1
    print("ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
