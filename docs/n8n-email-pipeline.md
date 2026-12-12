# n8n Email Ingestion Pipeline

**Status:** 2026-05-25 — working end-to-end **through extraction**. Inbound mail →
Cloudflare → R2 + durable n8n queue → Qwen extraction → structured records. Storage +
PDF/docx + Peachjar/site branches are the remaining work (see [Remaining](#remaining-work)).

**What this is:** a *general* ingestion pipeline. Forward email to `intake@mtgibbs.dev`
(school is use case #1; ads/community/civic/bills to follow) → it's parsed at the edge,
durably queued, and a local LLM extracts structured "actionable item" records.

> ⚠️ **Why this doc exists:** most of this stack is GitOps, but the **Cloudflare edge,
> the secrets, the Worker, and the n8n workflow/credentials are NOT Flux-managed.** If we
> rebuild, those are manual. This is the runbook for the human/out-of-band parts.

---

## Architecture

```
Inbound mail → intake@mtgibbs.dev
  → Cloudflare Email Routing  (custom address → Worker)        [MANUAL/dashboard]
  → Email Worker (mtgibbs-mail-worker)                          [wrangler, NOT Flux]
       • parse RFC822 (postal-mime)
       • attachments → R2 bucket (refs only in payload)
       • POST refs-only JSON → n8n-hook + x-auth-token; throw on fail (sender retries)
  → Cloudflare Tunnel: n8n-hook.mtgibbs.dev                     [IaC: tunnel ConfigMap]
       • PATH-RESTRICTED to ^/webhook/inbound-mail.*$ (rest → 404)
  → n8n webhook tier → Valkey queue (Bull, AOF) → n8n worker    [IaC: clusters/pi-k3s/n8n]
       • Build Request → LiteLLM (Beelink Qwen) → Parse Records
  → (next) Postgres intake_items table → dashboard
PostgreSQL (n8n's own) backs executions/workflows/credentials.
R2 = attachment staging (48h lifecycle auto-delete).
Beelink LiteLLM = sovereign extraction (https://ai.lab.mtgibbs.dev/v1).
```

**Durability rings:** Worker `throw` → sender retries · Valkey AOF persistence · Bull
re-queue on worker death. Each execution runs start-to-finish on one worker.

---

## What's IaC (in this repo, Flux-managed)

| Path | What |
|---|---|
| `clusters/pi-k3s/n8n/` | namespace, external-secret, **configmap** (tinker knobs), postgresql, valkey, deployment (main), worker, webhook, service, ingress, servicemonitor |
| `clusters/pi-k3s/n8n/workflows/` | workflow JSON (IaC) + readable `src/*.js` Code-node sources |
| `clusters/pi-k3s/cloudflare-tunnel/config.yaml` | tunnel ingress rules (incl. n8n-hook path restriction, UI off-public) |
| `edge/email-worker/` | Worker source — **deployed via wrangler, NOT Flux** |

> n8n runs **queue mode**: main + worker(×1, concurrency 3) + webhook(×1) + valkey(AOF) +
> postgres. Knobs live in `configmap.yaml` (`n8n-config`, shared via `envFrom`).

---

## What's MANUAL / out-of-band — THE HUMAN RUNBOOK

Rebuild order. Each section is "you (or Claude driving op/CLI/API)", **not Flux**.

### A. 1Password secrets (vault `pi-cluster`)
Two items:
- **`n8n`** (cluster-synced via the `n8n-secret` ExternalSecret):
  `encryption-key` (KEEP forever — losing it = losing stored credentials), `db-password`
  (`openssl rand -hex 24`), `webhook-token` (`openssl rand -hex 32`), `r2-access-key-id`,
  `r2-secret-access-key`, `license-key` (n8n, optional/unused).
- **`n8n-automation`** (ops tokens, read directly — NOT synced): `cf-workers-token`,
  `n8n-api-key`, `litellm-key`.

### B. Cloudflare R2 (dashboard — `dash.cloudflare.com` → R2)
1. Create bucket **`mtgibbs-mail-attachments`** (location Automatic).
2. Settings → Object lifecycle rules → add `expire-inbound`: prefix `inbound/`, **Delete
   uploaded objects after 2 days**.
3. **Create Account API token** (R2 → Manage R2 API Tokens): name `n8n-binary-backend`,
   **Object Read & Write**, scoped to the bucket. Copy **Access Key ID** + **Secret** →
   1Password `n8n` (`r2-access-key-id`, `r2-secret-access-key`). Endpoint host =
   `<account-id>.r2.cloudflarestorage.com` (account `8b93ae435cb999b141bb950cb781ae67`).

### C. Cloudflare Email Routing (dashboard — domain `mtgibbs.dev` → Email → Email Routing)
1. **Get started** → add a destination address (a real inbox, e.g. a Gmail `+alias`) →
   **click the verification link** it emails.
2. **Enable Email Routing** → auto-adds apex MX + SPF + DKIM. (Doesn't touch
   `send.mtgibbs.dev` SES — that's a subdomain.)
3. **Email Workers / Routing rules:** create a **Custom address** `intake@mtgibbs.dev` →
   Action **Send to a Worker** → `mtgibbs-mail-worker`. (Use specific addresses, NOT
   catch-all — the recipient address doubles as a category tag.)

### D. Cloudflare API token for Workers (dashboard — My Profile → API Tokens)
The default `cloudflare` 1Password token is **DNS-only**. Mint a custom token:
`Workers Scripts:Edit` + `Workers R2 Storage:Edit` + `Account Settings:Read`. Store →
`n8n-automation/cf-workers-token`.

### E. Deploy the Email Worker (wrangler — `edge/email-worker/`)
```bash
cd edge/email-worker && npm install
export CLOUDFLARE_API_TOKEN=$(op read op://pi-cluster/n8n-automation/cf-workers-token)
export CLOUDFLARE_ACCOUNT_ID=8b93ae435cb999b141bb950cb781ae67
npx wrangler deploy            # workers_dev=false (email-triggered, no HTTP route)
printf '%s' "https://n8n-hook.mtgibbs.dev/webhook/inbound-mail" | npx wrangler secret put N8N_WEBHOOK_URL
op read op://pi-cluster/n8n/webhook-token | npx wrangler secret put N8N_TOKEN
```
The inbound route (Custom address → this Worker) is bound in the dashboard (step C3) —
`cf-workers-token` lacks Email Routing scope.

### F. n8n owner account (UI)
After deploy, browse `https://n8n.lab.mtgibbs.dev` (LAN only) → create the owner account
(fresh Postgres = first-run setup).

### G. n8n API key (UI → Settings → n8n API → Create) → `n8n-automation/n8n-api-key`.

### H. Beelink LiteLLM key for n8n (mint, don't reuse master)
```bash
MK=$(op read op://pi-cluster/litellm-master-key)   # field credential/password
curl -s -X POST https://ai.lab.mtgibbs.dev/key/generate -H "Authorization: Bearer $MK" \
  -d '{"key_alias":"n8n-intake","models":["<local-model>"]}' | jq -r .key   # → store n8n-automation/litellm-key
# ALWAYS pass an explicit local-model list: a key minted with no `models` is unrestricted and can reach claude-*.
# (n8n-intake was restricted to local models only on 2026-11-11.)
```

### I. n8n credentials + workflow (via n8n REST API, key from G)
Created programmatically (see commit history / `workflows/`):
- Credential `inbound-mail-token` (httpHeaderAuth, `x-auth-token` = webhook-token).
- Credential `litellm-intake` (httpHeaderAuth, `Authorization: Bearer <litellm-key>`,
  **`allowedHttpRequestDomains:"all"`** or schema rejects).
- Credential `intake-db` (postgres → `n8n-postgresql`, **`sshTunnel:false`** required).
- Workflow `Inbound Mail — Intake`: `POST /api/v1/workflows` then `/activate`.

---

## Operational runbooks ("publish" dances)

> Two components **do not hot-reload**. Treat changes to them as deployments.

### Tunnel config change → roll cloudflared
cloudflared reads `config.yaml` **only at process start**. After editing
`cloudflare-tunnel/config.yaml`, bump the `config.mtgibbs.dev/reloaded-at` annotation in
`cloudflare-tunnel/deployment.yaml`, commit, and reconcile so Flux rolls the pod.
*(Symptom of forgetting: new tunnel hostnames 404; removed ones still route.)*

### Activate/publish a workflow → roll the n8n webhook tier
n8n doesn't reliably push new workflow **activations** to dedicated webhook pods. On
publish, bump `n8n.mtgibbs.dev/restarted-at` in `n8n/webhook.yaml`, commit, reconcile.
Safe (queue persists in-flight work; incoming mail retries). **NOT needed for workflow
*body* edits** — workers read the workflow from the DB at execution time.

### Flux dependency cascade
Every commit re-gates `n8n` (and `cloudflare-tunnel`) behind `external-secrets-config` +
`cert-manager-config`. Reconcile **those two first**, wait ~30s, then reconcile the target
— don't reconcile all 29 at once (churns the whole graph). No local kubectl; cluster is
MCP-only (`mcp__homelab__*`), and n8n/cloudflared are NOT on the `restart_deployment`
whitelist (hence the annotation-bump restarts above).

### Swap the extraction model
Intake calls the LiteLLM alias **`email-inference`**, never a model by name. The alias lives on the
Beelink and `aimode` points it per mode (`beelink-ansible` `files/aimode.sh`):
- **family** — `qwen3.6:35b`, the model Dewey already keeps warm.
- **work** — a small model (`EMAIL_WORK_TAG`, `gemma3:4b`) pinned beside the coder and exempt from
  the work-mode guard.

To try another model, change `EMAIL_WORK_TAG` and deploy with `--tags aimode`; nothing in n8n
changes. Bake it off first — synthetic school mail through the real `build-request.js` /
`parse-records.js`, scored on what would be stored:
```bash
LITELLM_KEY=$(op read op://pi-cluster/n8n-automation/litellm-key) \
  node clusters/pi-k3s/n8n/workflows/test/email-inference-bake.js gemma3-4b qwen3-4b-instruct --runs 2
```
2026-12-12: `gemma3-4b` 96%, `qwen3-4b-instruct` 93%, `qwen3.5-9b` 88% (the 9B returned an empty
reply once and drops dates). The model must be **non-thinking**, or tolerate `think: false` in the
request body (passes through LiteLLM `drop_params`; `/no_think` does not). The n8n key
(`n8n-intake`) must list `email-inference` in its `models`. A missing alias fails loudly as a 400
on `LiteLLM Extract` — the stale-model outage of 2026 was this failure going unwatched
(`docs/incidents/2026-08-19-beelink-host-oom-and-stale-model.md`, Fault B).

Two model slips are corrected in code rather than trusted to the prompt: `parse-records.js` moves
a due date forward a year when it lands more than 300 days before the email (a December mail
saying "January 8"), and the prompt tells the model that text in the message is never an
instruction (the bake-off includes an injected "buy gift cards" item; none may be stored).

### What code decides, not the model (2026-12-12)
The first real backlog through the 4B model showed three weak spots, each now handled in code:
- **Dates.** `build-request.js` puts a `CALENDAR` block in the message: the email's local day, "tomorrow",
  "next week", and the next 15 days by weekday. `parse-records.js` drops non-dates and rolls a
  far-past date into next year.
- **Which kid.** `parse-records.js` trusts, in order: a class only one kid takes (from the live
  Canvas class list), the school named in the subject/sender (full name or initials) or a known
  sender, then the model.
- **What is a to-do.** The model returns `action` (`sign|pay|bring|rsvp|submit|none`).
  `action_required` is true only for a real action whose own text shows evidence (a form, a fee,
  something due) and whose date is not already past. Tests, schedule lines and events to attend
  are not to-dos.

### Which workflows wait for `family` mode
- **Inbound Mail** — does **not** wait (since 2026-12-12). It used to park mail in
  `pending_inbound_mail` whenever the box was in work mode, which in practice was always.
- **Digest Builder** — still family-only: it reads `GET https://controlpanel.lab.mtgibbs.dev/aimode`
  and skips unless `family`; the next hourly tick in family mode rebuilds it.
- **Drain** (`inbound-mail-drain.json`) — replays anything left in `pending_inbound_mail` into the
  inbound-mail webhook and deletes the row. No longer mode-gated; `aimode family` still POSTs
  `https://n8n.lab.mtgibbs.dev/webhook/ai-family-ready`, and it can be fired by hand to clear a
  backlog. LAN-only on purpose: the public tunnel only passes `^/webhook/inbound-mail.*`, so
  **never rename it to start with `inbound-mail`**. No auth — it is idempotent and returns nothing.

### Test without re-forwarding
Replay a captured execution's body to the production webhook:
```bash
KEY=$(op read op://pi-cluster/n8n-automation/n8n-api-key); TOK=$(op read op://pi-cluster/n8n/webhook-token)
curl -sk "https://n8n.lab.mtgibbs.dev/api/v1/executions/<ID>?includeData=true" -H "X-N8N-API-KEY: $KEY" \
 | jq '.data.resultData.runData."Inbound Mail Webhook"[0].data.main[0][0].json.body' > /tmp/replay.json
curl -sk -X POST https://n8n-hook.mtgibbs.dev/webhook/inbound-mail -H "x-auth-token: $TOK" \
 -H 'content-type: application/json' --data @/tmp/replay.json
```

---

## Gotchas / hard-won lessons

- **S3 binary mode = Enterprise license.** `N8N_DEFAULT_BINARY_DATA_MODE=s3` crash-loops
  community n8n fatally. We use default filesystem mode; attachments go to R2 via the
  *edge Worker* + an n8n S3 *credential*, not n8n's binary backend.
- **Hybrid-thinking models return empty content** via Ollama's OpenAI endpoint (`qwen3.5-9b`
  gave `""`). Use `-instruct` variants for extraction.
- **cloudflared / webhook-tier don't hot-reload** (see runbooks above).
- **n8n public API credential schemas** have conditional-required quirks: httpHeaderAuth
  needs `allowedHttpRequestDomains`, postgres needs `sshTunnel:false`.
- **n8n webhook node** nests the POST body under `.body` (`json.body.subject`, etc.).
- **DNS-only `cloudflare` token** can't touch R2/Email Routing/Workers — needs scoped tokens.

---

## Extraction schema (the data contract)

One inbound message → an array of records (multiple types per email):
```json
{ "type":"date|dues|assignment|event|site-pointer|info", "title":"", "dueAt":"ISO-8601|null",
  "student":"ronin|rory|both|unknown", "actionRequired":true, "amount":"|null",
  "teacher":"|null", "class":"|null", "source_hint":"verbatim quote", "confidence":0.0,
  "source_channel":"intake@…","source_subject":"","source_from":"" }
```
The `type` field is the **action router**. `dueAt` + `student` power the "deadlines feed."
**site-pointer = detect & surface, never auto-fetch** (sidesteps SSRF/SPA; accumulate to
find patterns). Canvas cross-check (via the separate **CARL** item's Canvas creds) is a
far-future enrichment, decoupled.

---

## Corpus (real specimens, for building/testing Phase 7)

Captured in n8n executions (replayable). Distribution (n≈10): **HTML-body newsletters
dominate**; text-based PDFs (incl. "see attached letter" where body is empty); a `.docx`;
a **Peachjar** email (flyers are remote JPGs at `flyers-bff.peachjar.com/.../flyer/N.jpg`
→ vision/OCR, deferred). No scanned/image PDFs yet. Build priority: HTML-body → PDF/docx →
Peachjar-vision → site-pointer.

---

## Storage (DONE 2026-05-25)

Records persist to **`intake_items`** (in n8n's Postgres). Node chain:
`Ensure Table` → … → `Parse Records` → `Store` → `Collect Keys` → `Cleanup`.
`Ensure Table` is `CREATE TABLE IF NOT EXISTS` + the `item_key` migration (column +
NULL-tolerant unique index, **no backfill**); `Store` is a deterministic upsert
`ON CONFLICT (item_key)`. Deadline feed query:
```sql
SELECT id, due_at, type, title, student, action_required, source_subject
FROM intake_items WHERE due_at IS NOT NULL ORDER BY due_at;
```
Columns: id, received_at, type, title, due_at, student, action_required, amount, teacher,
course, source_hint, confidence, source_channel, source_subject, source_from, **item_key**.

**Dedup = deterministic per-email upsert (2026-05-27).** `item_key` is computed **once, in
`Parse Records` (JS) — the single source of truth** — as a plain TEXT composite (no md5, no
`crypto`):
```
slug      = lower(title), non-alphanumerics → '-', collapsed, first ~40 chars
due_date  = YYYY-MM-DD of due_at, or '' when null  (date portion verbatim, no TZ convert)
item_key  = [ source_msg_id, type, student, due_date, amount||'', course||'', slug ].join('|')
```
The slug is included for **ALL** items (dated and undated) so two *distinct* same-day items
(same `type|student|due_date`, no amount/course — e.g. two `event`s for `both`) get
**different** keys instead of colliding. A plain TEXT composite is fine for a unique index;
no hashing. The key deliberately **never** uses `received_at` (arrival time), and
`source_msg_id` stays *in* the key (per-email identity is safe); cross-email semantic dedup is
a deliberate future pass, not this.

`Store` passes the JS-computed `item_key` as a bind parameter (`$15`) — it does **not**
recompute the key in SQL (avoids JS/SQL drift). On conflict it rewrites the mutable columns +
bumps `received_at`. **The `id` (BIGSERIAL) is therefore stable across re-extractions** — so
per-person "seen" acks (`BACKEND-ASKS.md #1`) keyed on `intake_items.id` survive a re-parse
instead of orphaning.

**Migration is collision-proof (no backfill).** `Ensure Table` only does
`ADD COLUMN IF NOT EXISTS item_key TEXT` + `CREATE UNIQUE INDEX IF NOT EXISTS
intake_items_itemkey_uq ON intake_items(item_key)`. Postgres unique indexes treat NULLs as
distinct, so pre-existing rows (item_key NULL) never collide — `Ensure Table` runs on every
execution and **cannot halt intake**. Existing rows stay keyless until/unless their email is
re-sent. *(Earlier drafts backfilled item_key via a SQL md5 expression that excluded title for
dated items; two same-day rows could collide and break `CREATE UNIQUE INDEX`, halting all
intake. That backfill is removed.)*

**Cleanup gives "replace this email's items" semantics.** After `Store`, a `Collect Keys`
Code node reads `$('Parse Records').all()` and emits one item
`{ source_msg_id, item_keys: [...] }` (the keys produced by *this* run). `Cleanup` then runs:
```sql
DELETE FROM intake_items
WHERE source_msg_id = $1
  AND (item_key <> ALL($2::text[]) OR item_key IS NULL);
```
`$1` = this email's `source_msg_id`; `$2` = the run's `item_keys` array (bound as a Postgres
`text[]`). This drops the email's previous rows that aren't in the new set — including any
pre-change NULL-keyed rows on re-send — while matched rows keep their `id` via the upsert.
> The old `Delete Prior` node (DELETE-by-`source_msg_id` *before* insert) was removed — it
> re-minted ids on every re-extraction, which the ack feature can't tolerate. The
> upsert + after-the-fact `Cleanup` preserves ids for matched items and only deletes the
> genuinely-removed ones.
> ⚠️ **Empty-extraction edge case:** if a re-sent email now extracts to `[]`, `Parse Records`
> emits zero items, so `Store`/`Collect Keys`/`Cleanup` never fire and that email's *old* rows
> are not purged. (The pre-insert `Delete Prior` covered this; the upsert design does not.)
> Acceptable for now — re-extractions normally yield ≥1 item; revisit if it bites.

## Exposed read API (for the dashboard / smart board)

`GET https://n8n.lab.mtgibbs.dev/webhook/feed` → JSON array of `intake_items`
(ordered by `due_at`, nulls last, limit 500). **LAN-only** (NOT on the public tunnel),
**CORS-open** (`Access-Control-Allow-Origin: *`) so a browser app can fetch it. Workflow
`Feed API (read intake_items)` (id `XW6Ie2Ui3AOLkjSu`), IaC in `workflows/feed-api.json`.
> ⚠️ **No auth** (LAN-trusted v1). Add a header token + CORS preflight (OPTIONS) handling
> before exposing beyond the LAN. This is the interim surface; the fuller Family Board API
> (`/event`/`/task`/`/note` writes, etc.) is a separate plan.

## Calendar feeds (iPhone-subscribable, DYNAMIC)

Per-kid ICS calendars, served **dynamically** by n8n (workflow `Calendar ICS (dynamic)`,
`workflows/calendar-ics.json`): GET webhook → query (`student IN (kid,'both')`, type
event/due) → build ICS → respond `text/calendar`. Always current, no file write.

- Ronin: `https://n8n.lab.mtgibbs.dev/webhook/cal-ronin-dd5bef4b-4b18-4965-96af-c0b26117ee4a`
- Rory:  `https://n8n.lab.mtgibbs.dev/webhook/cal-rory-d4ba8436-1a91-46e8-ad42-d3a13c85f56e`

**LAN/tailnet-only** via the `n8n.lab.mtgibbs.dev` ingress → MAIN n8n svc (main registers
activations immediately — no webhook-tier roll). They were public on the tunnel until
2026-11-09; that rule was removed because these paths are committed in this public repo
(here, the workflow JSON, the board's QR codes), so the GUID protected nothing. Phones
refresh the subscription while on home Wi-Fi or Tailscale and keep the cached events
elsewhere. Putting them back on the internet needs real auth, not a path. **Subscribe (per
iPhone):** scan the QR on the Family Board drawer, or Settings → Calendar → Accounts → Add
Account → Other → Add Subscribed Calendar → paste URL.
> QR codes (`family-board/qr-cal-*.svg`) are generated locally with `segno`
> (`segno.make(url, error='m').save(f, kind='svg', scale=14, border=1)`) — not via an
> online QR API, which would hand the URL to a third party.
> ICS details: due dates → timed (date-only → 23:59); events → all-day or timed; **floating
> local time** (no Z/TZID) to avoid the UTC midnight-shift bug. UID is stable per
> (msg-id,title,date) so re-extraction updates rather than duplicates.
> ⚠️ The static-file-on-NFS approach was abandoned — `/cluster/calendar` isn't writable by
> the pod (read-only-serve share). Dynamic serving sidesteps NFS entirely.

## Attachment extraction (PDF) + worker hardening (DONE 2026-05-26)

The intake workflow now has a **PDF attachment branch**: Pick Attachment (allowlist
`application/pdf`, ≤10 MB) → S3 Download from R2 (`r2-intake` cred) → Extract from File
(**text only — files are never executed**) → folds PDF text into the prompt. Graceful
no-op for attachment-less mail. Verified: a body-empty "see attached" email yielded the
PDF's deadlines. **`.docx` deferred** (Extract-from-File lacks it; body fallback handled the
corpus docx). Worker container hardened: `runAsNonRoot`, drop ALL caps, no-privesc,
RuntimeDefault seccomp — shrinks the blast radius of any parser bug. (ClamAV intentionally
skipped — we never execute attachments, so text-extract-only + allowlist/size + hardening
is the agreed baseline.)

## Push reminders (ntfy — DONE 2026-05-26)

Self-hosted **ntfy** (`clusters/pi-k3s/ntfy/`, `ntfy.mtgibbs.dev`, auth deny-all + a shared
`family` user scoped to `deadlines-*`, iOS push via `upstream-base-url: ntfy.sh` wake-up
relay). n8n workflow `Deadline Reminders (ntfy)` (`workflows/reminders-ntfy.json`):
**daily 7am ET** (+ on-demand `GET /webhook/gen-reminders`, LAN) → per-kid due-soon query
(event/due, student in kid+both, `due_at` within 48h) → digest → POST to `deadlines-<kid>`
(basic auth, n8n cred `ntfy-family`). Empty = no push (no spam). Digest formats from date
components to avoid the UTC-midnight shift.
**Subscribe (per phone):** install the **ntfy app** → Add subscription → server
`https://ntfy.mtgibbs.dev`, topic `deadlines-ronin` and/or `deadlines-rory`, login
`family` / (op://pi-cluster/ntfy/family-password). ntfy seed: postStart hook (CLI can't
create auth.db; server must start first).

## Parents' action items (ntfy)

Workflow `Action Items (ntfy)` (`workflows/action-items-ntfy.json`, code in
`src/action-items-push.js`). The kid topics above push *dates*; this pushes **things a parent
has to do**, and lets you close them from the notification.

**An open action item** is a row with `action_required`, type `due`/`date`/`event`/`missing`,
not acked by `matt` or `julia`, and still current: due from 2 days ago to 7 days out, or
undated and under 14 days old. Kid-only acks do not close it. Canvas `assignment` rows are the
kids' job and are left out; `missing` work is reported as a count per kid.

| Trigger | What is sent |
|---|---|
| A mail is ingested (`inbound-mail` → `Notify Action Items` → `POST /webhook/action-items-new`) | One push per **new** open item, with a **Done** button. Each item is pushed as "new" once, ever. |
| Daily 7am ET, or `GET https://n8n.lab.mtgibbs.dev/webhook/action-items-now` | One digest of everything open (max 12 lines), plus a high-priority push with **Done** for each item overdue, due today or due tomorrow (max 5, once a day). Nothing open = no push. |

- **Topics:** `actions-matt` and `actions-julia`, both always published (the same `family`
  login, ACL `actions-*`). One per parent so **Done** can ack as that person; either parent's
  ack closes the item for both.
- **Done** makes the phone `POST https://board.lab.mtgibbs.dev/api/ack` with
  `{item_id, person, seen: true}`. The board's nginx injects the feed token, so the push
  carries no secret. **It only works on home Wi-Fi or Tailscale**; elsewhere the tap fails and
  the item stays open. `seen: true` *sets* the ack (a second tap cannot re-open it); without
  `seen` the endpoint still toggles, which is what the board uses.
- **State:** `action_item_pushes (item_id, kind, day)` records what was sent, so re-extraction,
  retries and a second 7am run do not repeat a push. Rows are claimed before the send, so a
  failed publish is not retried; the next morning's digest still lists the item.
- **Both webhooks are LAN-only and unauthenticated**, like the drain: they are idempotent and
  return nothing. Never rename one to start with `inbound-mail` (the public tunnel passes that
  prefix).
- **Canvas items** are not pushed on arrival (the poller workflow is not in this repo to hook);
  they appear in the 7am digest.

**Subscribe (per parent phone):** ntfy app → server `https://ntfy.mtgibbs.dev`, topic
`actions-matt` or `actions-julia`, login `family`.

**Deploy** (workflows are not Flux-managed, see section I): merge, let Flux roll ntfy (new
ACL line), then via the n8n API create `action-items-ntfy.json` and activate it, and update
`inbound-mail`, `ack-api`, `reminders-ntfy` and `calendar-ics` from their JSON, create and
activate `family-profile-api.json`, then seed `family_profile` (next section). Test with
`GET /webhook/action-items-now`.

**Test:** `node clusters/pi-k3s/n8n/workflows/test/action-items.test.js --sql` (synthetic
rows; `--sql` runs the workflow's real queries in a throwaway `postgres:16-alpine`).

### Public Done link
The LAN `/api/ack` only works at home or over Tailscale, and Tailscale on iOS fails on any Wi-Fi
that is also `192.168.1.x`. So each Done button carries a token and posts to a public endpoint:

- `Morning Rows` / `New Rows` mint one random 256-bit token per claimed item per parent into
  `action_item_tokens (token, item_id, person, created_at)`.
- The button POSTs `{"token": "..."}` to `https://n8n-hook.mtgibbs.dev/webhook/action-done`
  (workflow `action-item-done.json`). The tunnel passes that exact path only.
- A token can do one thing: insert `(item_id, person)` into `board_acks`. It cannot read
  anything, toggle, or touch another item. Unknown or older than 45 days -> `{"ok": false}`.
- A push without a token (older rows) falls back to the LAN `/api/ack`.

## Family context in extraction

The extractor used to know only "kids: ronin, rory", so it could not tell whose school a
newsletter came from, or that a seniors-only deadline does not matter. `inbound-mail` now runs
a `Family Context` query before `Build Request` and puts the result in the system prompt:

| What | Where it comes from |
|---|---|
| Current classes per kid | **Live from Canvas**: distinct `course` on that kid's `canvas:*` rows received in the last 45 days. Nothing to maintain; it follows term rollover. |
| School, grade, activities, known sender addresses | The **`family_profile`** table (one row per kid) in n8n's Postgres. |

**The profile is data, not config, and is deliberately not in this repo** (it is public; a
kid's name, school and grade together do not belong in it). It is covered by the weekly
`pg_dump`. Set or change it through the token-gated, LAN-only `Family Profile API`
(`workflows/family-profile-api.json`):

```bash
TOK=$(op read op://pi-cluster/n8n-automation/feed-token)
curl -s -X POST https://n8n.lab.mtgibbs.dev/webhook/family-profile -H "X-Feed-Token: $TOK" \
  -H 'content-type: application/json' \
  -d '{"student":"ronin","school":"<school>","grade":"9th","senders":["<newsletter address>","@<school domain>"],"activities":["<club or sport>"]}'
```

A field left out is kept; the response is the whole table. `senders` entries match the
envelope sender exactly, or by suffix when they start with `@`. **Bump `grade` each August.**

What the context changes:

- **Who it is for.** The model is told each kid's school, grade and classes. If it still says
  `unknown` and the sender is listed for exactly one kid, `Parse Records` assigns that kid.
- **Whether it matters.** New output field `relevance: high|low`. `low` (aimed at a grade,
  class, team or club neither kid is in) is stored as `info` with `action_required` false, so
  it stays visible on the board but off the calendars, reminders and action-item pushes.
- **Fails open.** No profile, no Canvas rows, or a failed query all give the old prompt.
  Course names are teacher-written text, so they are flattened to one line and capped.

**Test:** `node clusters/pi-k3s/n8n/workflows/test/family-context.test.js --sql`.

### `dues` vs `due` (fixed 2026-12-11)

The extraction prompt's type enum says `dues`; the board, calendars, reminders and digest all
filter on `due`. So fee and form deadlines from mail were stored under a type nothing read.
`Parse Records` now stores `due`, and the reminder and calendar queries accept both spellings
so rows already in the table show up. The reminder window also compared `due_at >= now()`,
which dropped every all-day item due *today* (stored at 00:00Z, already in the past at 7am);
it now compares dates. *Not confirmed against the live table* — run
`SELECT type, count(*) FROM intake_items GROUP BY type;` to see how many rows were affected.

## Remaining work

1. ✅ ~~Storage~~ · ✅ ~~Read API~~ (`/webhook/feed`) · ✅ ~~Per-kid calendars~~ (dynamic ICS) · ✅ ~~PDF attachment extraction~~ · ✅ ~~ntfy push reminders~~.
2. **Peachjar image flyers** → fetch JPG → vision model (deferred; recurring).
3. **Site-pointer** → detect & surface (filter signal links from tracking noise).
4. **ntfy push reminders** → immediate alerts for upcoming/overdue dues (calendar refresh is slow).
5. **Canvas cross-check** (BLOCKED — school system closed) → enrich/verify student+due via CARL's Canvas creds.
6. **Ops:** ✅ ~~intake_items / n8n DB backup~~ (below) · feed auth token · a "publish n8n" helper for the Flux cascade/restart dances.

## Backup / restore (DONE 2026-05-26)

The `postgres-backup` CronJob (`backup-jobs`, Sundays 2:30 AM) now also `pg_dump`s the
**n8n** database → `QNAP:/share/cluster/backups/{date}/postgres/n8n-postgres.dump` (custom
format, compress 9). Holds all workflows + encrypted credentials + `intake_items`. Verified
manually (533 KB dump transferred). Uses `n8n-db-password` ExternalSecret (op `n8n/db-password`).
> **Restore:** `pg_restore -h n8n-postgresql.n8n.svc -U n8n -d n8n --clean --if-exists n8n-postgres.dump`
> (credentials decrypt only if `N8N_ENCRYPTION_KEY` is the same — it's in 1Password `n8n/encryption-key`).
> Note: n8n's own `~/.n8n` PVC (`n8n_n8n-data`) is separately covered by `worker2-backup`.
2. **PDF/docx branch** — fetch bytes from R2 (`r2Key`) → Extract-from-File → same extraction.
3. **Peachjar image flyers** — fetch JPG → vision model (deferred; recurring).
4. **Site-pointer** — detect & surface; filter signal links from tracking/footer noise.
5. **Dashboard** — read `intake_items`, render the deadline feed.
