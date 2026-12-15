# Samsung Frame — DNS block (telemetry / ACR / ads / remote-mgmt / FOTA)

Device: Samsung Frame **QN50LS03BAFXZA** (Tizen 6.5, fw 1720.7), **Wi-Fi MAC `a0:d7:f3:b1:67:32`**
(wired MAC `b0:99:d7:17:c3:4d` unused). Origin: the `jailbreak-samsung-frame` research
project, Phase 2. Goal: block the above **without** breaking Smart Hub, app store, DRM/playback,
Art Mode or SmartThings.

## What is declarative (this PR)

| Piece | Where |
| :--- | :--- |
| Okazakee `pihole/block.txt` adlist (global, `[0, adults]`) | `pihole-samsung-frame` ConfigMap `blocklist-url.txt` |
| `samsung-frame` group; TV's MAC as a client in `[Default, samsung-frame]` | same ConfigMap `clients.txt` + `setup-job.sh` |
| 8 regex denies (group `samsung-frame` only), incl. `ospserver.net` FOTA pin | `deny-regex.txt` |
| 22 exact allows (group `samsung-frame` only) incl. the 3 must-not-block hosts | `allow.txt` |
| Pushed to **both** Pi-holes | `pihole-brainrot-setup-denylist-5` Job (Flux creates it on merge) |

Pi-hole is **v6** (`pihole/pihole:2026.11.0`), configured through the REST API by the
postStart hook + this Job — not `adlists.list`/`pihole -g`/the web UI. Gravity is rebuilt by the Job.

## What is NOT declarative (manual, on the UDM — see `unifi-ops` skill)

1. **DHCP reservation** for the TV (UniFi → client `a0:d7:f3:b1:67:32`, "Samsung"). It
   currently has **no fixed IP** (client record exists, `use_fixedip: false`, last seen ~2026-12-01).
   Suggested: `192.168.1.159` (next to the LG at `.158`; unused in the UDM client list; inside the
   `.100–.254` pool, which is fine for a reservation). **Not required for the block** (the
   Pi-hole client is MAC-matched, like the LG) but needed for stable query-log filtering and any
   per-IP firewall rule.
2. Nothing else on the UDM — **the bypass closing is already live** (below).

### Bypass closing — already done fleet-wide, verified in config 2026-12-15
- DHCP hands out only `192.168.1.55` / `.56` (`dhcpd_dns_1/2`); no `8.8.8.8` fallback is offered.
- IPv6 RDNSS: `dhcpdv6_dns_1/2` = Pi-hole link-locals (never a PD global — see `unifi-ops`).
  Over v6 the TV reaches Pi-hole as a link-local, which is why the client entry is **MAC-based**.
- Outbound **53 + 853** (UDP+TCP) from every non-infra client is dropped+logged: `LAN_IN 20001`,
  `LANv6_IN 25000`. Well-known DoH `:443` endpoints dropped at `LAN_IN 20003`.
- A Samsung TV (`192.168.1.154`) was already caught hardcoding `8.8.8.8` by the Vector → ntfy
  `dns-bypass` pipeline (2026-06-29 recap). Expect the Frame to trip it too — that is the lockdown
  working, not a fault. Don't add a per-TV rule; it would duplicate `20001`.
- Do **not** port-forward 26101 (sdb) or 26446 (root).

## Where this setup differs from the handoff

- **Okazakee `allow.txt` is NOT subscribed.** Pi-hole allow beats deny, and that list allows
  `su/snu/nsu.lge.com` (the LG firmware endpoints `pihole-denylist` blocks *on purpose*, 2026-11-07)
  and `lcprd1/lcprd2.samsungcloudsolution.net` + `osb-apps.samsungqbe.com` (which the handoff wants
  denied — the allow would silently cancel the deny). Instead its Samsung keep-working hosts are a
  curated, Frame-group-only exact-allow list minus those, plus the three must-not-block hosts. It is
  a snapshot (Okazakee 2026.12.11): re-diff against upstream occasionally.
- **`osb-apps.samsungqbe.com` deny is left off** (handoff: optional; Okazakee classes it
  keep-working for TV Plus/app-auth). Enable after the on-TV test if wanted.
- **OTN firmware hosts** (`otnprd*`, `samsungotn.net`) are left out of the allow list — they are
  part of the firmware pin's spirit and nothing subscribed blocks them anyway.
- **The Frame is in Default (group 0), not `adults`.** So the YouTube blackout applies to it
  (blocked outside 17:00–19:00). The LG is MAC-exempted into `adults`; to mirror that set
  `FRAME_BASE="$AID"` in `setup-job.sh` — Matt's call.
- **Okazakee's list is global** and so also reaches the LG (in `adults`); the handoff says that is
  intended. LG-specific breakage after merge → check the query log for `*.lge.com`/`lgtvsdp.com`.
- Verification uses the **query log**, not `pihole -q` (group-scoped, see below). No `pihole -g` /
  `pihole -q` shell is needed.

## Apply (Matt's go-ahead = merge the PR)

1. *(optional, first)* Make the UDM DHCP reservation above; reboot/renew the TV's Wi-Fi.
2. Merge the PR → Flux (`pihole` Kustomization) creates Job `pihole-brainrot-setup-denylist-5`.
   It runs against `.55` then `.56`, rebuilding gravity on each (~1–3 min each, sequentially).
3. Read the Job log (MCP `get_pod_logs`, ns `pihole`, label `app=pihole-brainrot`). Expect per host:
   `group samsung-frame -> HTTP 201`, `adlist …block.txt -> HTTP 201`,
   `deny regex samsung-frame (8)`, `allow exact samsung-frame-allow (22)`,
   `enforce … 8/8` and `22/22`, `client a0:d7:f3:b1:67:32 … POST 201 / PUT 200`
   (a repeat run shows 4xx on the POSTs and 200 on the PUTs — normal), then `gravity rebuild -> HTTP 200`.

## Verify

**Global entries (any LAN host, Okazakee list — not group-scoped):**
```bash
for s in 192.168.1.55 192.168.1.56; do
  dig +short samsungacr.com @$s            # expect 0.0.0.0
  dig +short log-config.samsungacr.com @$s # subdomain — expect 0.0.0.0
  dig +short acr-eu-prd.samsungcloud.tv @$s # expect 0.0.0.0
done
```

**Controls — must still resolve to a real IP (Okazakee keep-working hosts):**
```bash
for h in cdn.samsungcloudsolution.com osb.samsungqbe.com gpm.samsungqbe.com; do
  dig +short $h @192.168.1.55; dig +short $h @192.168.1.56
done
```

**Group-scoped denies (`lcprd1/2`, `rm.samsungqbe.com`, `ospserver.net`) only fire for the TV's MAC**,
so a `dig` from a laptop (or `pihole -q`, `test_dns_query`) shows them as *allowed* — that is
expected, not a failure. Confirm they are *present*, then watch the TV:
```bash
# present + bound to the group (run on a host with the Pi-hole API password in $PW; never paste it)
SID=$(curl -s -X POST http://192.168.1.55/api/auth -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" | jq -r .session.sid)
curl -s "http://192.168.1.55/api/domains/deny/regex?sid=$SID" | jq '.domains[]|select(.comment=="samsung-frame")|{domain,groups,enabled}'
curl -s "http://192.168.1.55/api/clients/a0%3Ad7%3Af3%3Ab1%3A67%3A32?sid=$SID" | jq '.clients[]|{client,groups}'
```
- **Query log** (`pihole.lab.mtgibbs.dev` → Query Log → filter client = TV MAC/IP; repeat on `.56`),
  10 min of normal use. Expect **blocked**: `lcprd1/lcprd2`, `acr*`, `samsungads`, `rm.samsungqbe.com`,
  and (on a manual update check) `*.ospserver.net`. Expect **no** blocked: `osb.samsungqbe.com`,
  `gpm.samsungqbe.com`, `cdn.samsungcloudsolution.com`, `*.samsungapps.com`, `*.samsungosp.com`.
- **On the TV:** Smart Hub, one streaming app, the app store, **Art Mode** wakes, SmartThings pairing.
- Any keep-working host that shows blocked → add it to `allow.txt` (PR + bump the Job name).
- **After root (Phase 5):** `tv exec --script ../tv/dns-check.sh` from the frame-privacy repo.
- Also confirm the LG still works after merge (its YouTube/Content Store) — Okazakee's list now covers it.

## Rollback

The Job is additive; reverting the PR stops *future* pushes but does **not** remove live entries.
Fastest, smallest-blast-radius first (do on **both** `.55` and `.56`; `$SID` as above):

1. **Un-scope the TV** (instantly stops all Frame-specific blocking; leaves LG/global untouched):
   `curl -s -X DELETE "http://$H/api/clients/a0%3Ad7%3Af3%3Ab1%3A67%3A32?sid=$SID"` — or Admin → Clients.
2. **Remove the group entries:** delete the `samsung-frame` group (Group Management) — Pi-hole
   removes its denies/allows' group links; delete the entries tagged comment `samsung-frame` /
   `samsung-frame-allow` (Domains) to clean up fully.
3. **Okazakee list:** Adlists → delete `…/Okazakee/tv-dns-blocklist/…/block.txt`, then Gravity → Update
   (or `curl -X POST "http://$H/api/action/gravity?sid=$SID"`). Affects the LG too.
4. Then revert the PR so the next Job re-run doesn't re-add anything (and `git revert` also drops
   the ConfigMap).

### Allowing a firmware update deliberately
Delete the live regex `(\.|^)ospserver\.net$` (Domains → Regex, on both Pi-holes) → TV checks for
updates → re-add (or re-run the Job). Remove the line from `deny-regex.txt` in a PR if it should stay off.

## Open questions for Matt
1. Frame in **Default** (YouTube blackout applies) or **`adults`** (exempt, like the LG)?
2. Reserve **`192.168.1.159`**? Also there's an unrelated UDM client `frame` (`90:82:c3:9b:56:f7`, last
   seen ~2026-11-28, DHCP) — an earlier Frame / different device? The research notes say the Wi-Fi MAC
   is `a0:d7:f3:…`; if the TV can rotate/randomise MACs, that entry shows how.
3. Enable the optional `osb-apps.samsungqbe.com` deny after the on-TV test?
