# Design: strict IoT sub-network (VLAN + SSID)

**Status:** PROPOSAL — nothing here has been applied. No change to the UDM, UniFi, Pi-hole or any
device is made by this PR. Every UDM step below needs Matt's explicit go-ahead after review.
**Date:** 2026-12-02 · **Trigger:** LG TV telemetry finding (PR #253).

## 1. Goal and non-goals

Put smart devices (TVs, Nest, appliances, car) on their own L3 segment so that (a) they cannot
reach the LAN, (b) every thing they say to the internet is attributable to a device, and (c) a
new device or a new destination is noticed.

Non-goals: segmenting kids' devices (rejected earlier: LAN gaming between the kids' machines,
see `docs/recaps/2026-06-29-dns-lockdown-bypass-alerting-and-phase3-reversal.md` §2), changing
IPv6 on the Default LAN (hard requirement there), or touching the cluster/infra addresses.

## 2. Discovery (read-only, 2026-12-02)

Method: read-only `list_*`/`get_*` calls through the `unifi` MCP (it was connected). No mutating
call, no curl, no key access. The MCP has no read-only mode, so only list/get tools were used.

| Finding | Value |
| :--- | :--- |
| Networks | One LAN, `Default`, `192.168.1.0/24`, **VLANs disabled**, no other internal network |
| DHCP | `.100–.254`, DNS handed out = Pi-hole `.55` / `.56`, 24h lease, NTP not set |
| Gateway IPv6 | PD from ISP, SLAAC, RA on, RDNSS = the two Pi-hole link-locals (per the lockdown work) |
| SSIDs | **One**: `pwny-wireless-AP`, WPA2-PSK, 2.4+5 GHz, all APs, not guest, L2 isolation off |
| Gear | UDM Pro Max, U6 LR, U7IW ("Basement AP"), US16P150 switch. No custom port profiles (default "All" passes every VLAN) |
| Firewall | **Zone-based**, not legacy (legacy `list_firewall_rule` is empty). Zones: Internal (Default), External, Gateway, Vpn, Hotspot, Dmz; Hotspot/Dmz have no networks |
| Custom policies | 5 policies × 4 destination zones, all with **source zone Internal**: allow DNS-infra resolvers, block public DNS (v4), allow infra→DoH, block DoH :443, block public DNS (v6); indexes 10000–10004; groups `fw-dns-infra` (`.48/28` + `.70`), `fw-dns-ports`, `fw-doh-*` |
| Logging | rsyslog on → `192.168.1.55:30514` (Vector). NetFlow **disabled**. DPI **disabled** (fingerprinting on). |
| Clients | 66 known clients (`list_user`). No active-station tool exists, so **AP association and online state could not be read** |

`unifi-ops/SKILL.md` still describes legacy rules and pre-migration IDs; PR #278 already adds a
staleness banner and plans the rewrite. This design uses the zone model.

### Client classification (names only; MAC-level table is kept outside this public repo)

| Class | Devices (by UniFi name / OUI) | Action |
| :--- | :--- | :--- |
| **IoT — move** | LG C9 TV (`.158`); Nest Hello, Nest Connect, two more Nest-OUI devices; Levoit humidifier; Tesla Model 3 (2 entries); Philips-Hue-OUI bridge; "frame", "Samsung", "Anker" (probably TV/Frame/charger, confirm) | Move in stages |
| **Unidentified** | ~10 clients with no name or hardware-ID names (`FA5CFCE1…`×3, `09AA01AC…`, `OTX-…`, `H6MQDN2Y7Y`, `2627-PW08…`, `MAC_unknown-…`, several blank) | Identify first (UniFi client page / AP association); default to IoT only after confirming |
| **Trusted — stay** | Matt/Julia phones, laptops, PCs, Watches, iPad, Pixel, moto; Julia's work MacBook + dock; Matt's work MacBooks | Untouched |
| **Kids / gaming — stay** | ronin-laptop, Rory-Laptop, kids' iPhone, XboxOne, Steam Decks ×3, Dark-Sun-Gwyndolin | Untouched (see §12 Q3 for Xbox) |
| **Infra — stay, `.48/28` + `.70`** | K3s Pis (`.51 .53 .55 .56 .57`), QNAP `.61`, DiskStation `.60`, Beelink `.70`, gaming PC `.80`, Matt-PC `.81` | Untouched; **never** put an IoT device in `.48–.63` |
| **Ambiguous** | Brother printer `.75`, "Living-Room" ×2 (likely Apple TV / HomePod) | Stay on trusted for now (§6) |

## 3. Network plan

| Item | Proposal |
| :--- | :--- |
| VLAN id / name | `20` / `IoT` |
| Subnet | `192.168.20.0/24`, gateway `.1` (no clash with `192.168.1/24`, Tailscale CGNAT, K3s `10.42/10.43`) |
| DHCP | `.100–.250`; `.2–.99` reserved for static reservations (TVs, Nest, Hue) so firewall groups and Pi-hole keying use stable IPs |
| DHCP DNS | `192.168.1.55`, `192.168.1.56` (same as LAN; never a public resolver) |
| Firewall zone | **New custom zone `IoT`** containing only this network. Not Internal: Internal→Internal is allow-all and the existing lockdown policies are scoped to source=Internal, so putting IoT there gets the DNS lockdown but no isolation |
| Ports | Default "All" port profile already trunks the VLAN to both APs and the switch. No switch config |
| IPv6 | **IPv4-only on IoT at first** (`ipv6_interface_type: none`). See §7 |
| mDNS | Off until §6 stage needs it |

## 4. SSID plan

**Recommendation: one new SSID `pwny-iot` bound to VLAN 20, WPA2-PSK (no WPA3 transition), 2.4 + 5 GHz,
band-steering off, min-rate off, not hidden, all APs.** Many IoT radios are 2.4 GHz-only and choke
on WPA3 or hidden SSIDs.

Considered: **per-device PPSK on the existing SSID** (mapped to VLAN 20; the UDM field
`private_preshared_keys_enabled` exists). Pros: per-device revocation. Cons: still forces every
device to re-enter a new key (so no migration saving), more config to track, and the PSK list is not
GitOps either. Defer; revisit if a device needs revoking individually.

Either way every device must be re-onboarded (new SSID credentials). Plan on 5–10 min per device;
Nest needs the Home app "change Wi-Fi" flow.

## 5. Firewall policy (zone model)

Principle: **IoT can reach the internet and exactly the LAN things it needs; nothing on the LAN
is reachable from IoT except replies.** Admin devices on Internal can initiate into IoT (UniFi
default Internal→custom zone is allow; verify before step 3 below).

Policy order matters (lower index first). Source zone = IoT unless noted. `[LOG]` = log to syslog.

| # | Dest zone | Action | Match | Why |
| :-: | :--- | :--- | :--- | :--- |
| 1 | Internal | Allow | → `fw-pihole` (`.55`,`.56`) UDP/TCP 53 | DNS to Pi-hole only |
| 2 | Internal | Allow | src `fw-iot-tv` → `.55` TCP 443 (+80) | Jellyfin/ingress for TVs only |
| 3 | Gateway | Allow | UDP 123, ICMP | NTP/ping to UDM (DHCP is implicit) |
| 4 | External | Block `[LOG]` | → ports 53/853 (all dests) | Mirrors existing "Block public DNS bypass" for IoT |
| 5 | External | Block `[LOG]` | → `fw-doh-endpoints` :443 | Mirrors existing DoH block (reuse the same group) |
| 6 | External | Allow | any (optionally UDP 123 logged) | Internet |
| 7 | Internal | Block `[LOG]` | any | Explicit, logged "IoT tried to reach LAN" — the best new-behaviour signal |
| 8 | Vpn / Hotspot / Dmz | Block `[LOG]` | any | Belt and braces |

Notes:
- The v6 mirror policy (existing #10004) is only needed if IPv6 is later enabled on IoT.
- The DNS-infra exemption groups are untouched; IoT is never a member of `fw-dns-infra`.
- Hardcoded-DNS devices (LG, Google/Chromecast fall back to `8.8.8.8`) get blocked by #4. That is the
  desired behaviour and the log line tells us who tried. If one breaks, the choice is allow-list
  or a NAT DNS redirect (UniFi NAT policies) — decide per device, don't pre-empt.
- UniFi cannot `ALLOW` by MAC in zone policies reliably across all firmware; use reserved IPs in
  address groups (`fw-iot-tv`).

## 6. Cross-VLAN exceptions: casting, AirPlay, Sonos, Jellyfin

| Need | What it takes | If skipped |
| :--- | :--- | :--- |
| **Chromecast / Google Cast** from phones on Internal | mDNS reflection between Internal and IoT (UniFi network setting `mdns`), Internal→IoT allow (default). Receivers usually only need established-return traffic; mirroring can need IoT→sender UDP | Cast button never appears / "no devices found" |
| **AirPlay (TV, HomePod, Apple TV)** | mDNS reflector **plus** AirPlay 2 opens connections *from the receiver back to the sender* on ephemeral ports → needs IoT→Internal allow to specific sender IPs, or many ports | Devices show but playback fails midway. This is the least reliable cross-VLAN protocol. **Recommendation: keep Apple TV/HomePod ("Living-Room") on the trusted LAN** |
| **Sonos** | None observed in inventory. If bought: mDNS + SSDP/1900 + TCP 1400/3400-3401 both ways; easier to keep on Internal | — |
| **Printer (AirPrint)** | mDNS + TCP 631/9100 Internal→IoT only | Printer invisible. Keep it trusted for now |
| **Jellyfin / local media** | Not discovery-based: TVs use a manual server address → ingress `.55:443` (rule #2) and Pi-hole resolves `*.lab.mtgibbs.dev` to it. DLNA/SSDP discovery is **not** carried and not needed | TV can't see Jellyfin → check #2 and group membership; NFS/SMB to QNAP is not used by TVs |

mDNS reflector vs targeted allows: use the reflector (one checkbox, only for the discovery
broadcast) plus **targeted** allows for the data path. Do not open IoT→Internal wholesale.
Reflector ↔ also leaks Internal device names to IoT; accept, or filter by service type if the UDM offers it.

## 7. IPv6

The earlier blackout came from the UDM proxying v6 DNS (every v6 query looked like `.1`, and a
PD-derived RDNSS went stale). Therefore: **IoT is IPv4-only first.** No RA on VLAN 20 means no
RDNSS to get wrong and no v6 bypass path (IoT→internet v6 would otherwise bypass the v4 DNS rules).
Cost: devices that insist on v6/Thread/Matter-over-v6 (possibly Nest) may degrade; test during the
Nest stage. If v6 is wanted later: SLAAC with `dhcpdv6_dns_*` = the two Pi-hole **link-locals**
(never a global), plus the v6 DNS-block policy, and re-run the SKILL.md verify block.

## 8. Pi-hole and Unbound

- **Pi-hole sees the real source IP** for routed IoT clients (good: per-device logs, unlike the v6
  proxy case). It **cannot see their MAC** (no shared L2). The existing `adults` allowlist job
  (`pihole-brainrot-setup-job`) assigns clients by MAC *or IP*: any device moving to VLAN 20 that
  is keyed by MAC (the LG TV is in `adults`) **silently falls into group 0 and inherits the
  YouTube blackout denies**. Re-key by reserved IP before moving it; bump the Job name per the
  dns-ops runbook.
- Add a Pi-hole group `iot` containing the CIDR `192.168.20.0/24` (specific IPs for `adults`
  override it). Put telemetry denies (PR #253 style) on `[0, adults, iot]`; keep the denylist
  ConfigMap as the only source of truth.
- Pi-hole listens on the node IPs `.55/.56`; nothing to change except the firewall allow (#1).
- Unbound is behind Pi-hole on `:5335` with `access-control 0.0.0.0/0 allow` and is not exposed to
  clients; no change.
- `docs/domain-map.md` / `secrets-map.md` are generated; regenerate after any manifest change
  (`bash scripts/check-generated-docs.sh`).

## 9. Telemetry observability

Everything lands in the existing Vector → Loki → Grafana path (same shape as `udm-fw-dns-bypass`).

1. **Firewall drops (cheapest, do first).** Policies #4/#5/#7/#8 are `[LOG]`. Extend the Vector
   `udm_syslog` filter beyond "Block public DNS bypass" to tag IoT rules as
   `source="udm-fw-iot"` (MAC from `MAC=` octets 7–12 as today; src IP identifies the device).
   Alert (ntfy, throttled like the bypass alert) on **any IoT→Internal block** — that is lateral-movement signal.
2. **Per-device DNS.** Because Pi-hole sees the real IP, export its query log per client. Event-driven
   route: Vector tails the Pi-hole log stream (Vector already collects pod logs) → Loki, labelled by
   client. *Verify Pi-hole v6 actually emits `pihole.log` to stdout before relying on it;* otherwise
   fall back to its API/FTL DB (a poller, which conflicts with the "reactive, not scheduled" preference, so prefer the log).
3. **Flows (destinations, bytes).** Enable UniFi NetFlow (IPFIX v10, port 2055, currently off) to a small
   collector (e.g. goflow2) exposed like the 30514 syslog NodePort, → Loki/Prometheus. Gives
   top talkers and *IP-level* new destinations that DNS can't see (hardcoded IPs). Adds a pod and a NodePort; stage after 1–2.
4. **Dashboard** (ConfigMap in `clusters/pi-k3s/monitoring/`, pattern of `dashboard-dns-bypass.yaml`):
   top talkers by device, top domains and blocked domains per client, LAN-attempts, new-device timeline.
5. **Alerts.**
   - *New device on VLAN 20:* UDM syslog carries DHCP lines (`log_all_contents: true`; verify the format) →
     alert on a MAC not in an allowlist ConfigMap.
   - *New destination:* LogQL `domains in last 1h unless domains in last 30d offset 1h` per client. Needs
     ≥30 d Loki retention; check before promising.
6. **Optional packet capture:** US16P150 supports port mirroring; mirror the AP/uplink port to a
   capture host for a one-off investigation. Almost all traffic is TLS, so expect SNI/metadata, not
   content. Not a standing service.

## 10. Migration plan (each step independently reversible)

Order: build empty, then one device at a time. Keep the old SSID untouched throughout. Move
anything with a family-visible failure (doorbell) last.

| Step | Do | Verify | Rollback |
| :-: | :--- | :--- | :--- |
| 0 | Create network `IoT` (VLAN 20), zone `IoT`, policies §5, SSID `pwny-iot`; Pi-hole `iot` group; Vector tag. **No devices.** Pre-flight: confirm Internal→IoT default allow and IoT→Internal default block; DNS from a test phone | A test phone on `pwny-iot`: DNS via `.55`, internet OK, `.61`/`.1.x` unreachable and logged, `8.8.8.8` blocked | Delete SSID, then policies, zone, network (nothing depends on them). Existing LAN is never edited |
| 1 | **Canary: Levoit humidifier** (cloud-only, 2.4 GHz, no one notices) | Works in vendor app; appears in Pi-hole per-device log | Re-join the old SSID |
| 2 | **LG C9 TV** (reserve IP first; re-key Pi-hole `adults`; add to `fw-iot-tv`) | YouTube/Netflix/Jellyfin work; Cast from phone if used; denylist (#253) still hits | Re-join old SSID; revert IP-key change |
| 3 | Other TVs/"frame"/Samsung/Hue bridge | Same checks | Same |
| 4 | **Nest** (Connect first, Hello last; do it when nobody is expecting a doorbell notification; v6 check per §7) | Live view, notifications, chime | Re-join old SSID; keep old SSID up ≥1 week |
| 5 | Tesla ×2 (update/charge-status) and identified "unidentified" devices | App connectivity | Same |
| 6 | After 2 clean weeks: consider ACL that blocks IoT-class devices from the old SSID (e.g. MAC filter) | — | Remove the filter |

Never skip the canary: Step 1 flushes out the policy ordering and logging without family impact.

## 11. OpenTofu vs by hand

Recommend **by hand first, codified second.** The pilot (PR #278, state unmerged; Spacelift
rejected in #277) has not passed its Phase 0 go/no-go (Network 11 provider issues
ubiquiti-community/terraform-provider-unifi#715, #718 around `Default` LAN import). Blocking IoT on
it would be wrong. But **the new objects are the easy case for IaC** — pure creates, no import of
the risky `Default` network. So:
1. Create them via the UI/MCP once, with Matt's go-ahead, and record the exact objects (ids, order) in SKILL.md.
2. Once #278 clears Phase 0, add the IoT network/zone/policies/SSID to the same module, adopted by
   `import {}` (same two-PR approve-plan checkpoint). Acceptance: the first plan shows only imports.
3. Do not let tofu manage the `Default` LAN or the DNS-lockdown objects until that pilot says so.

## 12. Open questions for Matt

1. **Go for step 0** (empty VLAN/SSID/policies) once you've reviewed this? Preferred window?
2. **Subnet/VLAN id**: `20` / `192.168.20.0/24` OK, or do you have a plan that conflicts?
3. **Xbox One**: gaming-LAN (stay trusted, my default) or IoT? Same for Steam Decks.
4. **Apple TV / HomePod ("Living-Room") and the Brother printer**: keep trusted (recommended) or move + accept AirPlay/AirPrint rules?
5. **The ~10 unidentified clients**: can you or the UniFi app tell me what they are? (The MCP has no active-station/AP view.)
6. **Hardcoded-DNS devices**: block and log (default) or add a NAT redirect to Pi-hole?
7. **IPv6 on IoT**: IPv4-only to start OK, given Nest/Matter may want v6?
8. **NetFlow collector**: OK to add a small pod + NodePort, or is DNS + firewall logs enough?
9. **SSID name / PSK**: `pwny-iot` fine? (PSK to 1Password only; never in Git.)
10. **Loki retention** for the 30-day "new destination" alert: is ≥30 d available?
11. **Ordering**: is a family-visible dip on the Nest doorbell during step 4 acceptable, and who tells Julia?
