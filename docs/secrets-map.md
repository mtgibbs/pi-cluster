# Secrets map — what exists, what it's for, and when NOT to mint a new one

> Read this **before adding any credential to a new or existing service.** It exists because an agent
> (me) invented a `ghcr-pull` token in 2026-08 when `ghcr-read-token` already did the job — the exact
> mistake this map prevents.

## The one rule

**Reuse before mint.** Shared *infrastructure* identities (pull images, send alerts, reach the NAS)
are one-per-role, not one-per-service. A new service references the existing item; it does **not**
create a parallel token. Mint a new secret only for a genuinely **per-workload** cred (this service's
own DB password, its own scoped LiteLLM key). When unsure: check the **auto-derived connectivity
graph at the bottom of this file** (every 1Password item + its fan-out + `⟵ SHARED` flags), the
curated tables below, or `grep -r "remoteRef" clusters/`. To walk it as an agent, load the
`secrets-graph` skill.

## How secrets work here

- Source of truth: **1Password**, vaults `pi-cluster` (default) and `homelab-agent` (Tier 1 only — see
  [Vaults](#vaults)). Nothing secret is committed — only `op://` paths.
- Delivery: **External Secrets Operator** → one `ClusterSecretStore` per vault: `onepassword`
  (`pi-cluster`) and `onepassword-homelab-agent` (`homelab-agent`). Each service has an `ExternalSecret`
  mapping `remoteRef.key: <item>/<field>` → a k8s Secret in its namespace; its `secretStoreRef` must
  name the store for the vault the item lives in.
- Path shape: `op://<vault>/<item>/<field>` ⇄ `remoteRef: { key: <item>/<field> }`.

## Vaults

| Vault | Holds | Readers | ESO store (bootstrap Secret in `external-secrets`) |
|---|---|---|---|
| `pi-cluster` (`4gyjexiqw5fzm4ucpcryl6k4wi`) | Everything not Tier 1 — incl. **all** Tier 2/3 | cluster ESO SA; Matt via 1Password app (**Touch ID**) | `onepassword` ← `onepassword-service-account` |
| `homelab-agent` (`kiabi5jm2l2p6w6wnnowmwoxxm`) | **Tier 1 only** — read-only, agent-safe creds (today: `local-llm-mcp`, `mcp-homelab-readonly`) | cluster ESO SA for this vault; laptop SA **`homelab-agent-laptop`** (read-only, this vault only) — **no prompt** | `onepassword-homelab-agent` ← `onepassword-homelab-agent-service-account` (synced by ESO from `pi-cluster` item `homelab-agent-eso/credential` — not hand-made) |

- **Laptop agent path:** `homelab-agent-laptop`'s token lives in macOS Keychain, generic password,
  service **`homelab-agent-op-token`**. `scripts/mcp-auth-headers.sh` (the `.mcp.json` `headersHelper`)
  reads it and calls `op read` against `homelab-agent`; anything in `pi-cluster` goes through the
  1Password app / Touch ID instead.
- **The rule:** **Tier 2 (cluster-acting) and Tier 3 (crown jewel) never go in `homelab-agent`.** That
  vault is readable without a human in the loop; putting a cluster-acting cred there silently removes
  the Touch ID gate. When in doubt, it stays in `pi-cluster`. (That's why `mcp-homelab` — the full MCP
  key plus `nas-private-key` — stays put. The homelab MCP got a separate **read-only** key instead,
  `mcp-homelab-readonly`, which the server scopes to `readOnly: true` tools.) The per-role servers
  follow the same split: full keys `mcp-<role>` in `pi-cluster`, read-only `mcp-<role>-readonly` in
  `homelab-agent`. Laptop tools use the full role keys (decided 2026-12-02): Claude via the
  user-scope helper `~/.claude/bin/homelab-mcp-headers` (Touch ID on connect), `oc ops` via
  1Password at launch; neither ever writes them to the Keychain.
- **Moving an item into `homelab-agent`:** repoint its ExternalSecret's `secretStoreRef.name` to
  `onepassword-homelab-agent` in the same PR, or it stops syncing (the old store can't see the item).
- Service-account vault grants are fixed at creation, so each vault/reader pair has its own SA token.
  Use item/vault **IDs** in `op://` refs from scripts so renames don't break them.

## Shared identities — REUSE, do not mint a parallel one

| Role | 1Password item | Materializes as | Used by |
|---|---|---|---|
| **Pull private GHCR images** | `ghcr-read-token/token` | `ghcr-pull-secret` (per-ns `dockerconfigjson`) + Flux `ghcr-credentials` | Flux image-automation (all `ghcr.io/mtgibbs/*`) + any private-image workload (`private-exit-node`; now new-horizons). **New private service:** copy `external-secret-ghcr.yaml` into its ns + `imagePullSecrets: [ghcr-pull-secret]`. Zero new creds. |
| **Push alerts** | `ntfy/family-password`, `discord-alerts/webhook-url`, `alertmanager/discord-alerts-webhook-url`, `healthchecks/watchdog-ping-url` | per-consumer Secret/env | ntfy family channel, Alertmanager→Discord, external watchdog. Reuse the topic/webhook — don't stand up a new alert identity per service. |
| **Reach the NAS (QNAP)** | `nas/uid`, `nas/gid`, `mcp-homelab/nas-private-key` | env / ssh key | backup jobs, media, anything mounting/rsync'ing the NAS. |
| **Cloudflare (DNS/tunnel)** | `cloudflare/api-token` (DNS-only), `cloudflare-tunnel/tunnel-token` | — | cert-manager DNS01, the tunnel. ⚠️ `cloudflare` token is **DNS-only** — not R2/Email/Workers. |
| **GitHub (as the automation)** | `mtgibbs-github/token`, `github-mirror-token/token`, the **review-hub GitHub App** | — | mirror backups, Renovate, PR review. Prefer the App for repo actions; one identity across repos. |

## Per-workload by design — mint one per service (NOT sprawl, just scope)

| Kind | Examples | Why separate |
|---|---|---|
| **LiteLLM virtual key** | `local-llm-mcp/litellm-key`, `mealie/litellm-key`, `review-hub/litellm-key`, `new-horizons/litellm-key` | Deliberate: per-consumer **cost attribution**, independent **rotation/revocation**, and **model scoping**. This is what virtual keys are for — not a violation of "reuse." |
| **App DB / app secrets** | `n8n/*`, `matrix/*`, `immich/*`, `mealie/db-password`, `grafana/password`, `pihole/password` | Genuinely private to that app. |
| **Service accounts / API tokens for that app** | `mtgibbs-spotify/*`, `opensubtitles/*`, `newshosting/*`, `protonvpn-credentials/*` | Third-party creds owned by one service. |
| **Beelink deploy runner** (`beelink-deploy` ns, phase 0) | `beelink-deploy-ssh/private-key` (**Tier 2**, root-equivalent on the Beelink, never `homelab-agent`), `beelink-deploy-github/token` (fine-grained, `beelink-ansible` Contents:read only) | Minted on purpose: the SSH key is a new revocable identity; the GitHub token is scoped read-only because `github-mirror-token`'s scope is unverified and a deployer that can write defeats the design. **Reused, not minted:** `ntfy/family-password` (alerts), `synology_backup/private key` (QNAP key the play asserts), and the 28 `deploy-ai-stack.sh` vars at their existing items (5 from `homelab-agent`, 23 from `pi-cluster`). Mounted as files only. Detail: `clusters/pi-k3s/beelink-deploy/README.md`. |

## Handling tiers (who/what may touch a cred)

1. **Safe, read-only** — pull tokens, LiteLLM keys, endpoints. Fine for automation; the *right* way to
   expose these to the harness is a **homelab-MCP diagnostic** (e.g. "verify this pull works"), **not** a
   raw keystore. See `[[reference_harness_claude_capabilities]]`.
2. **Cluster-acting** — `mcp-homelab/*` (restart/exec), kubeconfig. Behind the MCP's own auth; not on the
   harness hot path.
3. **Crown jewel** — anything that can destroy data or move money; stays **biometric / laptop-only**,
   never relocated into a container. (`backup-ops` SKILL, the op Touch-ID creds.)

**Image + PII note:** an image that bakes in PII (e.g. new-horizons' `profile/` = résumé) stays a
**private** GHCR package (pulled via `ghcr-read-token`). Only PII-free images may be public.

## Checklist — adding secrets to a service

1. **Pull a private image?** → reuse `ghcr-read-token` → `ghcr-pull-secret` (table above). Don't mint.
2. **Send alerts?** → reuse the ntfy topic / Discord webhook. Don't mint an alert identity.
3. **Call the local LLM?** → mint **one** scoped `op://pi-cluster/<service>/litellm-key` (per-workload,
   on purpose).
4. **App's own DB/API secret?** → mint `op://pi-cluster/<service>/<field>`, one `ExternalSecret`.
5. Never commit a value; only the `op://` path. Grep `clusters/` for the role before creating anything.

<!-- BEGIN GENERATED:secrets-graph -->
<!-- Regenerate with: node scripts/gen-secrets-graph.mjs clusters --inject docs/secrets-map.md -->
<!-- Do not hand-edit between these markers; edits are overwritten. Curate roles/tiers ABOVE, and the
     un-derivable consumers (HelmRelease/Flux/ClusterIssuer/app-config) in docs/secrets-overlay.yaml. -->

## Connectivity graph (auto-derived from `clusters/**`)

_90 ExternalSecrets · 81 1Password items · 94 consumer edges · 28 shared identities. Skeleton is regenerated; the un-derivable consumers come from `docs/secrets-overlay.yaml`._

### Reuse lens — shared identities and their fan-out

```mermaid
graph LR
  n1kotqp1(["🔑 ai-controlpanel"])
  nmkon8k["beelink-deploy-vars<br/>(beelink-deploy)"]
  n1kotqp1 --> nmkon8k
  nt8drys["homepage-ai-controlpanel<br/>(homepage)"]
  n1kotqp1 --> nt8drys
  nfv1hq8(["🔑 cloudflare"])
  nfv1hq8 --> nmkon8k
  n1r7tfcz["cloudflare-api-token<br/>(cert-manager)"]
  nfv1hq8 --> n1r7tfcz
  n14ulz31(["🔑 fabro"])
  nr8be8h["fabro-server-env<br/>(fabro)"]
  n14ulz31 --> nr8be8h
  nbsjbtm["fabro-vault-seed<br/>(fabro)"]
  n14ulz31 --> nbsjbtm
  n1b02850["factory-intake-env<br/>(fabro)"]
  n14ulz31 --> n1b02850
  n1uid43c(["🔑 ghcr-read-token"])
  n5qxjnc["ghcr-pull-secret<br/>(beelink-deploy)"]
  n1uid43c --> n5qxjnc
  n1dgsmvl["ghcr-pull-secret<br/>(flux-system)"]
  n1uid43c --> n1dgsmvl
  ngm0cfn["ghcr-pull-secret<br/>(harness-fleet)"]
  n1uid43c --> ngm0cfn
  ntfx3mc["ghcr-pull-secret<br/>(harness)"]
  n1uid43c --> ntfx3mc
  n1v7jq0b["ghcr-pull-secret<br/>(new-horizons)"]
  n1uid43c --> n1v7jq0b
  nada4m5["ghcr-pull-secret<br/>(private-exit-node)"]
  n1uid43c --> nada4m5
  n8i3u24(["🔑 harness-coordinator"])
  n8i3u24 --> nmkon8k
  nq5a56a["harness-worker-build-codex<br/>(harness-fleet)"]
  n8i3u24 --> nq5a56a
  ngvl95k["harness-worker-build-converge<br/>(harness-fleet)"]
  n8i3u24 --> ngvl95k
  np8hd7e["harness-coordinator<br/>(harness)"]
  n8i3u24 --> np8hd7e
  n8ivklm(["🔑 harness-fleet"])
  n8ivklm --> nbsjbtm
  n1ykti58["harness-dispatcher<br/>(harness-fleet)"]
  n8ivklm --> n1ykti58
  n8ivklm --> nq5a56a
  n8ivklm --> ngvl95k
  ngx122p["github-token<br/>(kelos-tasks)"]
  n8ivklm --> ngx122p
  nlpp9r3["litellm-key<br/>(kelos-tasks)"]
  n8ivklm --> nlpp9r3
  n1ofxib0(["🔑 immich"])
  ny2dudm["immich-db-password<br/>(backup-jobs)"]
  n1ofxib0 --> ny2dudm
  n5hax0d["homepage-immich<br/>(homepage)"]
  n1ofxib0 --> n5hax0d
  n1jrvgeg["immich-secret<br/>(immich)"]
  n1ofxib0 --> n1jrvgeg
  n1gptomm(["🔑 kiwix-mcp"])
  n1gptomm --> nmkon8k
  n1lxvqt3["kiwix-mcp-secrets<br/>(kiwix-mcp)"]
  n1gptomm --> n1lxvqt3
  n1i56kz5(["🔑 local-llm-mcp"])
  n11zg80s["beelink-deploy-vars-agent<br/>(beelink-deploy)"]
  n1i56kz5 --> n11zg80s
  n1lrdo71["local-llm-mcp-secrets<br/>(local-llm-mcp)"]
  n1i56kz5 --> n1lrdo71
  n1q5n4i0(["🔑 matrix"])
  nl4z3ja["matrix-db-password<br/>(backup-jobs)"]
  n1q5n4i0 --> nl4z3ja
  n1pub2h4["matrix-secret<br/>(matrix)"]
  n1q5n4i0 --> n1pub2h4
  ngra4wa(["🔑 mcp-cluster-ops-readonly"])
  ngra4wa --> n11zg80s
  n9dmvf5["mcp-cluster-ops-readonly<br/>(mcp-homelab)"]
  ngra4wa --> n9dmvf5
  nsg65ys(["🔑 mcp-homelab"])
  nsujb4j["homepage-servarr<br/>(homepage)"]
  nsg65ys --> nsujb4j
  n1onwzk3["mcp-homelab-secrets<br/>(mcp-homelab)"]
  nsg65ys --> n1onwzk3
  n5uvems["mcp-household-secrets<br/>(mcp-homelab)"]
  nsg65ys --> n5uvems
  n1jf9vtl["mcp-media-secrets<br/>(mcp-homelab)"]
  nsg65ys --> n1jf9vtl
  nghdbx9["mealie-ai-secret<br/>(mealie)"]
  nsg65ys --> nghdbx9
  nxmumnv(["🔑 mcp-homelab-readonly"])
  n1icbr5["agent-media-investigator<br/>(agents)"]
  nxmumnv --> n1icbr5
  n1054qib["agent-ops-investigator<br/>(agents)"]
  nxmumnv --> n1054qib
  n1ky4zo3["agent-sec-researcher<br/>(agents)"]
  nxmumnv --> n1ky4zo3
  n3t8m4i["mcp-homelab-readonly<br/>(mcp-homelab)"]
  nxmumnv --> n3t8m4i
  n17jv5my(["🔑 mcp-household-readonly"])
  n17jv5my --> n11zg80s
  n9jkwup["mcp-household-readonly<br/>(mcp-homelab)"]
  n17jv5my --> n9jkwup
  nqumlet(["🔑 mcp-media-readonly"])
  nqumlet --> n11zg80s
  n1igok8c["mcp-media-readonly<br/>(mcp-homelab)"]
  nqumlet --> n1igok8c
  n3ag6ad(["🔑 mcp-network-debug-readonly"])
  n3ag6ad --> n11zg80s
  nf3ppb0["mcp-network-debug-readonly<br/>(mcp-homelab)"]
  n3ag6ad --> nf3ppb0
  n1q7i1nq(["🔑 mealie"])
  nlf4zo["mealie-db-password<br/>(backup-jobs)"]
  n1q7i1nq --> nlf4zo
  n1q7i1nq --> nghdbx9
  n14gjuh4["mealie-secret<br/>(mealie)"]
  n1q7i1nq --> n14gjuh4
  nez177h(["🔑 n8n"])
  n12hamnt["n8n-db-password<br/>(backup-jobs)"]
  nez177h --> n12hamnt
  n1c98ym["n8n-secret<br/>(n8n)"]
  nez177h --> n1c98ym
  n1wjj1ny(["🔑 n8n-agent-alert-webhook"])
  n1k2o83e["n8n-agent-flux-webhook<br/>(flux-system)"]
  n1wjj1ny --> n1k2o83e
  nsibs2u["alertmanager-n8n-agents<br/>(monitoring)"]
  n1wjj1ny --> nsibs2u
  nmyw6do(["🔑 new-horizons"])
  nl73o2w["new-horizons-push-secrets<br/>(new-horizons)"]
  nmyw6do --> nl73o2w
  n15c4kkr["new-horizons-secrets<br/>(new-horizons)"]
  nmyw6do --> n15c4kkr
  n11ze3z4(["🔑 ntfy"])
  n1o9206l["beelink-deploy-creds<br/>(beelink-deploy)"]
  n11ze3z4 --> n1o9206l
  nojsaoj["vector-ntfy<br/>(log-aggregation)"]
  n11ze3z4 --> nojsaoj
  n1uq0z0w["model-watch-secret<br/>(model-watch)"]
  n11ze3z4 --> n1uq0z0w
  nldvrgo["ntfy-secret<br/>(ntfy)"]
  n11ze3z4 --> nldvrgo
  n1roymf4(["🔑 pihole"])
  n8qc14h["homepage-pihole<br/>(homepage)"]
  n1roymf4 --> n8qc14h
  n1k98biw["homepage-pihole-secondary<br/>(homepage)"]
  n1roymf4 --> n1k98biw
  n1roymf4 --> n1onwzk3
  n1p110tl["mcp-network-debug-secrets<br/>(mcp-homelab)"]
  n1roymf4 --> n1p110tl
  n3et26g["pihole-secret<br/>(pihole)"]
  n1roymf4 --> n3et26g
  n1ivmgwl(["🔑 radarr.lab.mtgibbs.dev"])
  n1ivmgwl --> nsujb4j
  n1y414oe["servarr-api-keys<br/>(media)"]
  n1ivmgwl --> n1y414oe
  n11zgkdg(["🔑 romm"])
  n16tyf6["romm-db-password<br/>(backup-jobs)"]
  n11zgkdg --> n16tyf6
  n1la4zm0["romm-secret<br/>(romm)"]
  n11zgkdg --> n1la4zm0
  n2hueew(["🔑 sonarr.lab.mtgibbs.dev"])
  n2hueew --> nsujb4j
  n2hueew --> n1y414oe
  nl58ty6(["🔑 synology_backup"])
  nwkg7g7["backup-ssh-key<br/>(backup-jobs)"]
  nl58ty6 --> nwkg7g7
  nl58ty6 --> nmkon8k
  n1qkhz78["backup-ssh-key<br/>(media)"]
  nl58ty6 --> n1qkhz78
  n1naqehf(["🔑 tailscale"])
  nngykci["homepage-tailscale<br/>(homepage)"]
  n1naqehf --> nngykci
  n1x2g4ot["operator-oauth<br/>(tailscale)"]
  n1naqehf --> n1x2g4ot
  n1533bpo(["🔑 unifi"])
  n16b5hkq["unifi-credentials<br/>(backup-jobs)"]
  n1533bpo --> n16b5hkq
  n1ln5yrf["homepage-unifi<br/>(homepage)"]
  n1533bpo --> n1ln5yrf
```

### 1Password items — source of truth (shared = reuse before mint)

- **agent-bus-codex** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **agent-bus-harness-claude** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **agent-bus-harness-claude-2** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **agent-bus-pulse** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **agent-bus-qwen** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **agent-media-investigator** → 1 ExternalSecret(s):
    - `agents/agent-media-investigator`
- **agent-ops-investigator** → 1 ExternalSecret(s):
    - `agents/agent-ops-investigator`
- **agent-runner** → 1 ExternalSecret(s):
    - `agents/agent-runner`
- **agent-sec-researcher** → 1 ExternalSecret(s):
    - `agents/agent-sec-researcher`
- **ai-controlpanel** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars`
    - `homepage/homepage-ai-controlpanel`
- **alertmanager** → 1 ExternalSecret(s):
    - `monitoring/alertmanager-discord`
- **anthropic-api** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **beelink-deploy-github** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-creds`
- **beelink-deploy-ssh** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-creds`
- **calibre-web-smtp** → 1 ExternalSecret(s):
    - `media/calibre-web-smtp`
- **cloudflare** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars`
    - `cert-manager/cloudflare-api-token`
- **cloudflare-tunnel** → 1 ExternalSecret(s):
    - `cloudflare-tunnel/cloudflare-tunnel`
- **coding-harness-github-pat** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **dewey** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **discord-alerts** → 1 ExternalSecret(s):
    - `flux-system/discord-webhook`
- **fabro** → 3 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `fabro/fabro-server-env`
    - `fabro/fabro-vault-seed`
    - `fabro/factory-intake-env`
- **factory-intake** → 1 ExternalSecret(s):
    - `fabro/factory-intake-env`
- **gemini-api** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **ghcr-read-token** `safe` → 6 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/ghcr-pull-secret`
    - `flux-system/ghcr-pull-secret`
    - `harness-fleet/ghcr-pull-secret`
    - `harness/ghcr-pull-secret`
    - `new-horizons/ghcr-pull-secret`
    - `private-exit-node/ghcr-pull-secret`
- **github-mirror-token** → 1 ExternalSecret(s):
    - `backup-jobs/github-mirror-token`
- **grafana** → 1 ExternalSecret(s):
    - `monitoring/grafana-secret`
- **harness-coordinator** → 4 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars`
    - `harness-fleet/harness-worker-build-codex`
    - `harness-fleet/harness-worker-build-converge`
    - `harness/harness-coordinator`
- **harness-fleet** → 6 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `fabro/fabro-vault-seed`
    - `harness-fleet/harness-dispatcher`
    - `harness-fleet/harness-worker-build-codex`
    - `harness-fleet/harness-worker-build-converge`
    - `kelos-tasks/github-token`
    - `kelos-tasks/litellm-key`
- **healthchecks** → 1 ExternalSecret(s):
    - `monitoring/alertmanager-healthchecks`
- **homelab-agent-eso** → 1 ExternalSecret(s):
    - `external-secrets/onepassword-homelab-agent-service-account`
- **immich** → 3 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/immich-db-password`
    - `homepage/homepage-immich`
    - `immich/immich-secret`
- **jellyfin** → 1 ExternalSecret(s):
    - `homepage/homepage-jellyfin`
- **kelos** → 1 ExternalSecret(s):
    - `kelos-system/kelos-console-token`
- **kiwix-mcp** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars`
    - `kiwix-mcp/kiwix-mcp-secrets`
- **litellm-master-key** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **litellm-postgres** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **litellm-postgres-backup-ro** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **litellm-spend-exporter** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **local-llm-mcp** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars-agent`
    - `local-llm-mcp/local-llm-mcp-secrets`
- **log-drain** → 1 ExternalSecret(s):
    - `log-aggregation/vector-heroku-drain`
- **matrix** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/matrix-db-password`
    - `matrix/matrix-secret`
- **mcp-cluster-ops** → 1 ExternalSecret(s):
    - `mcp-homelab/mcp-cluster-ops-secrets`
- **mcp-cluster-ops-readonly** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars-agent`
    - `mcp-homelab/mcp-cluster-ops-readonly`
- **mcp-homelab** `cluster-acting` → 5 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `homepage/homepage-servarr`
    - `mcp-homelab/mcp-homelab-secrets`
    - `mcp-homelab/mcp-household-secrets`
    - `mcp-homelab/mcp-media-secrets`
    - `mealie/mealie-ai-secret`
- **mcp-homelab-readonly** → 4 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `agents/agent-media-investigator`
    - `agents/agent-ops-investigator`
    - `agents/agent-sec-researcher`
    - `mcp-homelab/mcp-homelab-readonly`
- **mcp-household** → 1 ExternalSecret(s):
    - `mcp-homelab/mcp-household-secrets`
- **mcp-household-readonly** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars-agent`
    - `mcp-homelab/mcp-household-readonly`
- **mcp-media** → 1 ExternalSecret(s):
    - `mcp-homelab/mcp-media-secrets`
- **mcp-media-readonly** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars-agent`
    - `mcp-homelab/mcp-media-readonly`
- **mcp-network-debug** → 1 ExternalSecret(s):
    - `mcp-homelab/mcp-network-debug-secrets`
- **mcp-network-debug-readonly** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-vars-agent`
    - `mcp-homelab/mcp-network-debug-readonly`
- **mealie** → 3 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/mealie-db-password`
    - `mealie/mealie-ai-secret`
    - `mealie/mealie-secret`
- **model-watch** → 1 ExternalSecret(s):
    - `model-watch/model-watch-secret`
- **mtgibbs-github** → 1 ExternalSecret(s):
    - `mtgibbs-site/mtgibbs-github`
- **mtgibbs-spotify** → 1 ExternalSecret(s):
    - `mtgibbs-site/mtgibbs-spotify`
- **mtgibbs-tracking** → 1 ExternalSecret(s):
    - `mtgibbs-site/mtgibbs-tracking`
- **n8n** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/n8n-db-password`
    - `n8n/n8n-secret`
- **n8n-agent-alert-webhook** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `flux-system/n8n-agent-flux-webhook`
    - `monitoring/alertmanager-n8n-agents`
- **n8n-automation** → 1 ExternalSecret(s):
    - `family-board/family-board-feed`
- **nas** `crown-jewel` → 1 ExternalSecret(s):
    - `flux-system/nfs-credentials`
- **new-horizons** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `new-horizons/new-horizons-push-secrets`
    - `new-horizons/new-horizons-secrets`
- **newshosting** → 1 ExternalSecret(s):
    - `media/newshosting-credentials`
- **ntfy** → 4 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `beelink-deploy/beelink-deploy-creds`
    - `log-aggregation/vector-ntfy`
    - `model-watch/model-watch-secret`
    - `ntfy/ntfy-secret`
- **opencode-coder** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **opensubtitles** → 1 ExternalSecret(s):
    - `media/opensubtitles-credentials`
- **openwebui** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **ops-pipeline** → 1 ExternalSecret(s):
    - `beelink-deploy/beelink-deploy-vars`
- **pihole** → 5 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `homepage/homepage-pihole`
    - `homepage/homepage-pihole-secondary`
    - `mcp-homelab/mcp-homelab-secrets`
    - `mcp-homelab/mcp-network-debug-secrets`
    - `pihole/pihole-secret`
- **private-exit-node** → 1 ExternalSecret(s):
    - `private-exit-node/exit-node-secrets`
- **protonvpn-credentials** → 1 ExternalSecret(s):
    - `media/protonvpn-credentials`
- **qbit.lab.mtgibbs.dev** → 1 ExternalSecret(s):
    - `media/qbittorrent-credentials`
- **radarr.lab.mtgibbs.dev** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `homepage/homepage-servarr`
    - `media/servarr-api-keys`
- **renovate** → 1 ExternalSecret(s):
    - `renovate/renovate-secrets`
- **review-hub** → 1 ExternalSecret(s):
    - `review-hub/review-hub-secrets`
- **romm** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/romm-db-password`
    - `romm/romm-secret`
- **sabnzbd.lab.mtgibbs.dev** → 1 ExternalSecret(s):
    - `homepage/homepage-servarr`
- **sonarr.lab.mtgibbs.dev** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `homepage/homepage-servarr`
    - `media/servarr-api-keys`
- **synology_backup** `crown-jewel` → 3 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/backup-ssh-key`
    - `beelink-deploy/beelink-deploy-vars`
    - `media/backup-ssh-key`
- **tailscale** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `homepage/homepage-tailscale`
    - `tailscale/operator-oauth`
- **unifi** → 2 ExternalSecret(s):  ⟵ **SHARED — reuse, do not mint a parallel one**
    - `backup-jobs/unifi-credentials`
    - `homepage/homepage-unifi`
- **uptime-kuma** → 1 ExternalSecret(s):
    - `uptime-kuma/uptime-kuma-secret`

### ExternalSecret → k8s Secret → consumers

- **`agents/agent-media-investigator`** ← `agent-media-investigator`, `mcp-homelab-readonly`
  produces Secret `agent-media-investigator` in `agents`
    → _agent-runner-rendered Job for the media-investigator agent (envFrom; see clusters/pi-k3s/agents/README.md)_ (curated: not a pod-spec ref)
- **`agents/agent-ops-investigator`** ← `agent-ops-investigator`, `mcp-homelab-readonly`
  produces Secret `agent-ops-investigator` in `agents`
    → _agent-runner-rendered Job for the ops-investigator agent (envFrom; see clusters/pi-k3s/agents/README.md)_ (curated: not a pod-spec ref)
- **`agents/agent-runner`** ← `agent-runner`
  produces Secret `agent-runner` in `agents`
    → `agents/agent-runner` (Deployment, env)
- **`agents/agent-sec-researcher`** ← `agent-sec-researcher`, `mcp-homelab-readonly`
  produces Secret `agent-sec-researcher` in `agents`
    → _agent-runner-rendered Job for the sec-researcher agent (envFrom, agent container only; see clusters/pi-k3s/agents/README.md)_ (curated: not a pod-spec ref)
- **`backup-jobs/backup-ssh-key`** ← `synology_backup`
  produces Secret `backup-ssh-key` in `backup-jobs`
    → `backup-jobs/git-mirror-backup` (CronJob, volume)
    → `backup-jobs/k3s-datastore-backup` (CronJob, volume)
    → `backup-jobs/mariadb-backup` (CronJob, volume)
    → `backup-jobs/media-backup` (CronJob, volume)
    → `backup-jobs/postgres-backup` (CronJob, volume)
    → `backup-jobs/pvc-backup` (CronJob, volume)
    → `backup-jobs/restore-test` (CronJob, volume)
    → `backup-jobs/unifi-backup` (CronJob, volume)
    → `backup-jobs/worker2-backup` (CronJob, volume)
- **`backup-jobs/github-mirror-token`** ← `github-mirror-token`
  produces Secret `github-mirror-token` in `backup-jobs`
    → `backup-jobs/git-mirror-backup` (CronJob, volume)
- **`backup-jobs/immich-db-password`** ← `immich`
  produces Secret `immich-db-password` in `backup-jobs`
    → `backup-jobs/postgres-backup` (CronJob, env)
- **`backup-jobs/matrix-db-password`** ← `matrix`
  produces Secret `matrix-db-password` in `backup-jobs`
    → `backup-jobs/postgres-backup` (CronJob, env)
- **`backup-jobs/mealie-db-password`** ← `mealie`
  produces Secret `mealie-db-password` in `backup-jobs`
    → `backup-jobs/postgres-backup` (CronJob, env)
- **`backup-jobs/n8n-db-password`** ← `n8n`
  produces Secret `n8n-db-password` in `backup-jobs`
    → `backup-jobs/postgres-backup` (CronJob, env)
- **`backup-jobs/romm-db-password`** ← `romm`
  produces Secret `romm-db-password` in `backup-jobs`
    → `backup-jobs/mariadb-backup` (CronJob, env)
- **`backup-jobs/unifi-credentials`** ← `unifi`
  produces Secret `unifi-credentials` in `backup-jobs`
    → `backup-jobs/unifi-backup` (CronJob, env)
- **`beelink-deploy/beelink-deploy-creds`** ← `beelink-deploy-github`, `beelink-deploy-ssh`, `ntfy`
  produces Secret `beelink-deploy-creds` in `beelink-deploy`
    → `beelink-deploy/beelink-deploy-check` (CronJob, volume)
    → `beelink-deploy/beelink-deploy-drift` (CronJob, volume)
- **`beelink-deploy/beelink-deploy-vars`** ← `agent-bus-codex`, `agent-bus-harness-claude`, `agent-bus-harness-claude-2`, `agent-bus-pulse`, `agent-bus-qwen`, `ai-controlpanel`, `anthropic-api`, `cloudflare`, `coding-harness-github-pat`, `dewey`, `gemini-api`, `harness-coordinator`, `kiwix-mcp`, `litellm-master-key`, `litellm-postgres`, `litellm-postgres-backup-ro`, `litellm-spend-exporter`, `opencode-coder`, `openwebui`, `ops-pipeline`, `synology_backup`
  produces Secret `beelink-deploy-vars` in `beelink-deploy`
    → `beelink-deploy/beelink-deploy-check` (CronJob, volume)
    → `beelink-deploy/beelink-deploy-drift` (CronJob, volume)
- **`beelink-deploy/beelink-deploy-vars-agent`** ← `local-llm-mcp`, `mcp-cluster-ops-readonly`, `mcp-household-readonly`, `mcp-media-readonly`, `mcp-network-debug-readonly`
  produces Secret `beelink-deploy-vars-agent` in `beelink-deploy`
    → `beelink-deploy/beelink-deploy-check` (CronJob, volume)
    → `beelink-deploy/beelink-deploy-drift` (CronJob, volume)
- **`beelink-deploy/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `beelink-deploy`
    → `beelink-deploy/beelink-deploy-check` (CronJob, imagePull)
    → `beelink-deploy/beelink-deploy-drift` (CronJob, imagePull)
- **`cert-manager/cloudflare-api-token`** ← `cloudflare`
  produces Secret `cloudflare-api-token` in `cert-manager`
    → _cert-manager ClusterIssuer (DNS01 apiTokenSecretRef)_ (curated: not a pod-spec ref)
- **`cloudflare-tunnel/cloudflare-tunnel`** ← `cloudflare-tunnel`
  produces Secret `cloudflare-tunnel` in `cloudflare-tunnel`
    → `cloudflare-tunnel/cloudflared` (Deployment, env)
    → `cloudflare-tunnel/cloudflared` (Deployment, volume)
- **`external-secrets/onepassword-homelab-agent-service-account`** ← `homelab-agent-eso`
  produces Secret `onepassword-homelab-agent-service-account` in `external-secrets`
    → _ClusterSecretStore onepassword-homelab-agent (onepasswordSDK auth.serviceAccountSecretRef)_ (curated: not a pod-spec ref)
- **`fabro/fabro-server-env`** ← `fabro`
  produces Secret `fabro-server-env` in `fabro`
    → `fabro/fabro` (StatefulSet, env)
    → `fabro/fabro` (StatefulSet, envFrom)
- **`fabro/fabro-vault-seed`** ← `fabro`, `harness-fleet`
  produces Secret `fabro-vault-seed` in `fabro`
    → `fabro/fabro` (StatefulSet, volume)
- **`fabro/factory-intake-env`** ← `fabro`, `factory-intake`
  produces Secret `factory-intake-env` in `fabro`
    → `fabro/factory-intake` (Deployment, envFrom)
- **`family-board/family-board-feed`** ← `n8n-automation`
  produces Secret `family-board-feed` in `family-board`
    → `family-board/family-board` (Deployment, env)
- **`flux-system/discord-webhook`** ← `discord-alerts`
  produces Secret `discord-webhook` in `flux-system`
    → _Flux notification-controller (Provider in flux-notifications/)_ (curated: not a pod-spec ref)
- **`flux-system/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `flux-system`
    → _Flux source/kustomize/helm controllers (ghcr.io/mtgibbs registry auth)_ (curated: not a pod-spec ref)
- **`flux-system/n8n-agent-flux-webhook`** ← `n8n-agent-alert-webhook`
  produces Secret `n8n-agent-flux-webhook` in `flux-system`
    → _Flux notification-controller (Provider n8n-agents in flux-notifications/n8n-agents.yaml; bearer header to n8n's agent-sec-revision webhook)_ (curated: not a pod-spec ref)
- **`flux-system/nfs-credentials`** ← `nas`
  produces Secret `nfs-credentials` in `flux-system`
    → _Flux Kustomizations (postBuild.substituteFrom NAS uid/gid, 4 refs in infrastructure.yaml)_ (curated: not a pod-spec ref)
- **`harness-fleet/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `harness-fleet`
    → `harness-fleet/harness-dispatcher` (Deployment, imagePull)
- **`harness-fleet/harness-dispatcher`** ← `harness-fleet`
  produces Secret `harness-dispatcher` in `harness-fleet`
    → `harness-fleet/harness-dispatcher` (Deployment, env)
- **`harness-fleet/harness-worker-build-codex`** ← `harness-coordinator`, `harness-fleet`
  produces Secret `harness-worker-build-codex` in `harness-fleet`
    → ⚠️ _no consumer found in-repo — verify (app-config wired, or orphaned)_
- **`harness-fleet/harness-worker-build-converge`** ← `harness-coordinator`, `harness-fleet`
  produces Secret `harness-worker-build-converge` in `harness-fleet`
    → ⚠️ _no consumer found in-repo — verify (app-config wired, or orphaned)_
- **`harness/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `harness`
    → `harness/harness-coordinator` (Deployment, imagePull)
- **`harness/harness-coordinator`** ← `harness-coordinator`
  produces Secret `harness-coordinator` in `harness`
    → `harness/harness-coordinator` (Deployment, env)
- **`homepage/homepage-ai-controlpanel`** ← `ai-controlpanel`
  produces Secret `homepage-ai-controlpanel` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-immich`** ← `immich`
  produces Secret `homepage-immich` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-jellyfin`** ← `jellyfin`
  produces Secret `homepage-jellyfin` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-pihole`** ← `pihole`
  produces Secret `homepage-pihole` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-pihole-secondary`** ← `pihole`
  produces Secret `homepage-pihole-secondary` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-servarr`** ← `mcp-homelab`, `radarr.lab.mtgibbs.dev`, `sabnzbd.lab.mtgibbs.dev`, `sonarr.lab.mtgibbs.dev`
  produces Secret `homepage-servarr` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-tailscale`** ← `tailscale`
  produces Secret `homepage-tailscale` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`homepage/homepage-unifi`** ← `unifi`
  produces Secret `homepage-unifi` in `homepage`
    → `homepage/homepage` (Deployment, envFrom)
- **`immich/immich-secret`** ← `immich`
  produces Secret `immich-secret` in `immich`
    → `immich/immich-postgresql` (Deployment, env)
- **`kelos-system/kelos-console-token`** ← `kelos`
  produces Secret `kelos-console-token` in `kelos-system`
    → _kelos HelmRelease (consoleServer.secretName; mounted by the kelos-console-server Deployment as its static login token)_ (curated: not a pod-spec ref)
- **`kelos-tasks/github-token`** ← `harness-fleet`
  produces Secret `github-token` in `kelos-tasks`
    → _Kelos-controller-rendered Task Jobs (Workspace factory-trial spec.secretRef; GITHUB_TOKEN/GH_TOKEN env + token file; see clusters/pi-k3s/kelos/README.md)_ (curated: not a pod-spec ref)
- **`kelos-tasks/litellm-key`** ← `harness-fleet`
  produces Secret `litellm-key` in `kelos-tasks`
    → _Kelos-controller-rendered Task Jobs (Task podOverrides.env LITELLM_KEY; see clusters/pi-k3s/kelos/README.md)_ (curated: not a pod-spec ref)
- **`kiwix-mcp/kiwix-mcp-secrets`** ← `kiwix-mcp`
  produces Secret `kiwix-mcp-secrets` in `kiwix-mcp`
    → `kiwix-mcp/kiwix-mcp` (Deployment, env)
- **`local-llm-mcp/local-llm-mcp-secrets`** ← `local-llm-mcp`
  produces Secret `local-llm-mcp-secrets` in `local-llm-mcp`
    → `local-llm-mcp/local-llm-mcp` (Deployment, env)
- **`log-aggregation/vector-heroku-drain`** ← `log-drain`
  produces Secret `vector-heroku-drain` in `log-aggregation`
    → `log-aggregation/vector` (Deployment, env)
- **`log-aggregation/vector-ntfy`** ← `ntfy`
  produces Secret `vector-ntfy` in `log-aggregation`
    → `log-aggregation/vector` (Deployment, env)
- **`matrix/matrix-secret`** ← `matrix`
  produces Secret `matrix-secret` in `matrix`
    → `matrix/matrix-postgresql` (Deployment, env)
    → `matrix/synapse` (Deployment, volume)
- **`mcp-homelab/mcp-cluster-ops-readonly`** ← `mcp-cluster-ops-readonly`
  produces Secret `mcp-cluster-ops-readonly` in `mcp-homelab`
    → `mcp-homelab/mcp-cluster-ops` (Deployment, env)
- **`mcp-homelab/mcp-cluster-ops-secrets`** ← `mcp-cluster-ops`
  produces Secret `mcp-cluster-ops-secrets` in `mcp-homelab`
    → `mcp-homelab/mcp-cluster-ops` (Deployment, env)
- **`mcp-homelab/mcp-homelab-readonly`** ← `mcp-homelab-readonly`
  produces Secret `mcp-homelab-readonly` in `mcp-homelab`
    → `mcp-homelab/mcp-homelab` (Deployment, env)
- **`mcp-homelab/mcp-homelab-secrets`** ← `mcp-homelab`, `pihole`
  produces Secret `mcp-homelab-secrets` in `mcp-homelab`
    → `mcp-homelab/mcp-homelab` (Deployment, env)
    → `mcp-homelab/mcp-homelab` (Deployment, volume)
- **`mcp-homelab/mcp-household-readonly`** ← `mcp-household-readonly`
  produces Secret `mcp-household-readonly` in `mcp-homelab`
    → `mcp-homelab/mcp-household` (Deployment, env)
- **`mcp-homelab/mcp-household-secrets`** ← `mcp-homelab`, `mcp-household`
  produces Secret `mcp-household-secrets` in `mcp-homelab`
    → `mcp-homelab/mcp-household` (Deployment, env)
- **`mcp-homelab/mcp-media-readonly`** ← `mcp-media-readonly`
  produces Secret `mcp-media-readonly` in `mcp-homelab`
    → `mcp-homelab/mcp-media` (Deployment, env)
- **`mcp-homelab/mcp-media-secrets`** ← `mcp-homelab`, `mcp-media`
  produces Secret `mcp-media-secrets` in `mcp-homelab`
    → `mcp-homelab/mcp-media` (Deployment, env)
- **`mcp-homelab/mcp-network-debug-readonly`** ← `mcp-network-debug-readonly`
  produces Secret `mcp-network-debug-readonly` in `mcp-homelab`
    → `mcp-homelab/mcp-network-debug` (Deployment, env)
- **`mcp-homelab/mcp-network-debug-secrets`** ← `mcp-network-debug`, `pihole`
  produces Secret `mcp-network-debug-secrets` in `mcp-homelab`
    → `mcp-homelab/mcp-network-debug` (Deployment, env)
- **`mealie/mealie-ai-secret`** ← `mcp-homelab`, `mealie`
  produces Secret `mealie-ai-secret` in `mealie`
    → `mealie/mealie-ai-provider-bootstrap-v3` (Job, env)
- **`mealie/mealie-secret`** ← `mealie`
  produces Secret `mealie-secret` in `mealie`
    → `mealie/mealie-postgresql` (Deployment, env)
    → `mealie/mealie` (Deployment, env)
- **`media/backup-ssh-key`** ← `synology_backup`
  produces Secret `backup-ssh-key` in `media`
    → `media/restore-__APP__` (Job, volume)
- **`media/calibre-web-smtp`** ← `calibre-web-smtp`
  produces Secret `calibre-web-smtp` in `media`
    → _calibre-web SMTP config (app-internal env; verify)_ (curated: not a pod-spec ref)
- **`media/newshosting-credentials`** ← `newshosting`
  produces Secret `newshosting-credentials` in `media`
    → _SABnzbd server config (app-internal; NOT a manifest ref — verify or prune)_ (curated: not a pod-spec ref)
- **`media/opensubtitles-credentials`** ← `opensubtitles`
  produces Secret `opensubtitles-credentials` in `media`
    → _Bazarr provider config (app-internal; NOT a manifest ref — verify or prune)_ (curated: not a pod-spec ref)
- **`media/protonvpn-credentials`** ← `protonvpn-credentials`
  produces Secret `protonvpn-credentials` in `media`
    → `media/qbittorrent` (Deployment, env)
- **`media/qbittorrent-credentials`** ← `qbit.lab.mtgibbs.dev`
  produces Secret `qbittorrent-credentials` in `media`
    → `media/qbittorrent` (Deployment, env)
- **`media/servarr-api-keys`** ← `radarr.lab.mtgibbs.dev`, `sonarr.lab.mtgibbs.dev`
  produces Secret `servarr-api-keys` in `media`
    → `media/import-resolver` (CronJob, env)
- **`model-watch/model-watch-secret`** ← `model-watch`, `ntfy`
  produces Secret `model-watch-secret` in `model-watch`
    → `model-watch/model-watch` (CronJob, env)
- **`monitoring/alertmanager-discord`** ← `alertmanager`
  produces Secret `alertmanager-discord` in `monitoring`
    → _kube-prometheus-stack HelmRelease (Alertmanager Discord receiver, valuesFrom)_ (curated: not a pod-spec ref)
- **`monitoring/alertmanager-healthchecks`** ← `healthchecks`
  produces Secret `alertmanager-healthchecks` in `monitoring`
    → _kube-prometheus-stack HelmRelease (Alertmanager watchdog ping, valuesFrom)_ (curated: not a pod-spec ref)
- **`monitoring/alertmanager-n8n-agents`** ← `n8n-agent-alert-webhook`
  produces Secret `alertmanager-n8n-agents` in `monitoring`
    → _kube-prometheus-stack HelmRelease (alertmanagerSpec.secrets mount; n8n-agents receiver bearer credentials_file)_ (curated: not a pod-spec ref)
- **`monitoring/grafana-secret`** ← `grafana`
  produces Secret `grafana-secret` in `monitoring`
    → _kube-prometheus-stack HelmRelease (grafana.admin existingSecret)_ (curated: not a pod-spec ref)
- **`mtgibbs-site/mtgibbs-github`** ← `mtgibbs-github`
  produces Secret `mtgibbs-github` in `mtgibbs-site`
    → `mtgibbs-site/mtgibbs-site` (Deployment, envFrom)
- **`mtgibbs-site/mtgibbs-spotify`** ← `mtgibbs-spotify`
  produces Secret `mtgibbs-spotify` in `mtgibbs-site`
    → `mtgibbs-site/mtgibbs-site` (Deployment, envFrom)
- **`mtgibbs-site/mtgibbs-tracking`** ← `mtgibbs-tracking`
  produces Secret `mtgibbs-tracking` in `mtgibbs-site`
    → `mtgibbs-site/mtgibbs-site` (Deployment, envFrom)
- **`n8n/n8n-secret`** ← `n8n`
  produces Secret `n8n-secret` in `n8n`
    → `n8n/n8n-postgresql` (Deployment, env)
    → `n8n/n8n-webhook` (Deployment, envFrom)
    → `n8n/n8n-worker` (Deployment, envFrom)
    → `n8n/n8n` (Deployment, envFrom)
- **`new-horizons/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `new-horizons`
    → `new-horizons/new-horizons` (Deployment, imagePull)
- **`new-horizons/new-horizons-push-secrets`** ← `new-horizons`
  produces Secret `new-horizons-push-secrets` in `new-horizons`
    → ⚠️ _no consumer found in-repo — verify (app-config wired, or orphaned)_
- **`new-horizons/new-horizons-secrets`** ← `new-horizons`
  produces Secret `new-horizons-secrets` in `new-horizons`
    → `new-horizons/new-horizons` (Deployment, env)
- **`ntfy/ntfy-secret`** ← `ntfy`
  produces Secret `ntfy-secret` in `ntfy`
    → `ntfy/ntfy` (Deployment, env)
- **`pihole/pihole-secret`** ← `pihole`
  produces Secret `pihole-secret` in `pihole`
    → `pihole/pihole-brainrot-allow` (CronJob, env)
    → `pihole/pihole-brainrot-block` (CronJob, env)
    → `pihole/pihole-brainrot-setup-denylist-4` (Job, env)
    → `pihole/pihole-exporter-secondary` (Deployment, env)
    → `pihole/pihole-exporter` (Deployment, env)
    → `pihole/pihole-secondary` (Deployment, env)
    → `pihole/pihole` (Deployment, env)
- **`private-exit-node/exit-node-secrets`** ← `private-exit-node`
  produces Secret `exit-node-secrets` in `private-exit-node`
    → `private-exit-node/exit-node-gateway` (Deployment, env)
- **`private-exit-node/ghcr-pull-secret`** ← `ghcr-read-token`
  produces Secret `ghcr-pull-secret` in `private-exit-node`
    → `private-exit-node/exit-node-gateway` (Deployment, imagePull)
- **`renovate/renovate-secrets`** ← `renovate`
  produces Secret `renovate-secrets` in `renovate`
    → `renovate/renovate` (CronJob, envFrom)
- **`review-hub/review-hub-secrets`** ← `review-hub`
  produces Secret `review-hub-secrets` in `review-hub`
    → `review-hub/review-hub` (Deployment, env)
- **`romm/romm-secret`** ← `romm`
  produces Secret `romm-secret` in `romm`
    → `romm/romm-mariadb` (Deployment, env)
    → `romm/romm` (Deployment, env)
- **`tailscale/operator-oauth`** ← `tailscale`
  produces Secret `operator-oauth` in `tailscale`
    → _tailscale-operator HelmRelease (OAuth client for the operator)_ (curated: not a pod-spec ref)
- **`uptime-kuma/uptime-kuma-secret`** ← `uptime-kuma`
  produces Secret `uptime-kuma-secret` in `uptime-kuma`
    → `uptime-kuma/autokuma` (Deployment, env)

<!-- END GENERATED:secrets-graph -->
