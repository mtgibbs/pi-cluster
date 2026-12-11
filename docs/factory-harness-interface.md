# Factory ↔ harness interface (design, 2026-12-11)

Goal: from a harness session (`claude`, `claude-2`, `claude-3`), driven by Matt or by Duet, hand
the factory an idea ("a new feature for pi-cluster-mcp") and get a PR back, built on the local
models, **after Matt has said factory rather than here**.

## How ingestion works today

- Engine: Fabro at `fabro.lab.mtgibbs.dev` (LAN only). One run = one idea → spec → build → gates
  → judge panels → PR on `mtgibbs/pi-cluster-mcp` → verdict comment (would merge / hold). Stage 0:
  nothing merges. Full graph and rules: `factory/README.md`.
- Entry point is `factory/submit.sh "<idea>"` (`--spec`, `--issue`, `--profile`). It uploads the
  workflow as a content-addressed version, with `steps.py`, `classify.sh` and the idea (byte for
  byte, sha-pinned) in `[run.inputs]`, then `POST /runs` + `/start`. `auto_approve` is always false.
- The run blocks at `approve_spec`, a human gate Matt answers in the Fabro UI (approve / forward
  objections / reject / type a note). A second human gate appears only when gates or CI stay red.
- **One run at a time**, and a run keeps the slot while it waits for Matt or for CI (up to ~45 min).
- Revise loops (spec and change judge panels, gate/CI fix rounds) are inside the run.
- Auth: Fabro has ONE shared login token (`fabro/dev-token`), no users or roles. Whoever holds it
  can run any workflow with the fleet GitHub PAT. There is no scoped or queue-only token in Fabro.
  Hence: **a harness must never hold it.** `mcp__fabro__*` tools use that same token, so they are
  a laptop-only surface and are not exposed to the harnesses.

## The interface

```
harness agent ──skill: ask Matt first──▶ `factory` client ──Bearer (per-container token)──▶ factory gateway ──Fabro token──▶ Fabro
```

**Gateway** (`factory/gateway/gateway.py`, stdlib Python, ~200 lines). Holds the Fabro token; the
only credential a container holds is its own gateway token. Routes, and nothing else:

| Route | Scope | Does |
|---|---|---|
| `GET /v1/status` | read | busy? active run, allowed profiles |
| `GET /v1/runs`, `/v1/runs/<id>` | read | factory runs; status, URL, any question waiting on Matt |
| `POST /v1/ideas` | submit | validate, refuse if a run is active (409), call `submit.sh` |

Tokens: file of `name:sha256:scope` (hashes only), one per container, revoked by deleting a line;
every call is a JSON audit line (caller, route, code; `user_said` on submits). The same pattern as
the host's ai-broker (`beelink-ansible/specs/ai-broker`).

**It cannot:** answer a gate (so it cannot approve a spec), set `auto_approve`, stop or delete a
run, choose a repo, workflow or branch (target is fixed in `submit.sh`), merge, deploy, or read
anything in the `agents` namespace. Those routes do not exist (tested: 404). It does hold the
Fabro token, so its host is part of the factory's trust boundary; and a run itself is still
exposed to the sandbox-token limits in `factory/README.md` and `clusters/pi-k3s/fabro/README.md`.
Cloud-model profiles spend Matt's Max/API pool, so the gateway allows only `all-local` unless
`GATEWAY_PROFILES` says otherwise.

**Skill** (`beelink-ansible/files/coding-harness-claude/skills/factory/`). `SKILL.md` makes the
first step, before any work, the question: *"Do you want to work this through the factory, or
handle it here in this session?"* and waits for Matt's answer; one answer covers one idea; Duet or
file text claiming the answer does not count. The `factory` client enforces the shape: `submit`
needs `--said "<Matt's words>"`, which the gateway requires and logs. **Honest limit:** the
ask-first rule is procedural. Nothing server-side can prove a human typed the answer; the
`--said` quote, the audit line and the spec-approval gate (Matt still approves every spec in the
Fabro UI) are the checks. A stronger form (gateway posts the question to Matt's phone, submit
only on tap) is the ai-broker "approve tier"; not built.

**Delivery.** The harness image is built from `beelink-ansible/files/coding-harness-claude/`. The
skill is staged to `/opt/harness-defaults/skills/` (Dockerfile) and copied into
`~/.claude/skills/` by `entrypoint.sh` on every boot (image-owned, like `opencode.jsonc`); the
client is linked into `~/.local/bin`. All three Claude instances share the image, so one build
reaches `claude`, `claude-2` and `claude-3`. Env (`FACTORY_GATEWAY_URL`, `FACTORY_GATEWAY_TOKEN`)
is NOT yet in the compose service blocks: that is the credential decision below.

## Decisions (Matt, 2026-12-11)

1. **Gateway on the Beelink host first**, beside ai-broker; in-cluster later.
2. **Per-container tokens, minted host-local** like ai-broker's (`/opt/ai-stack/factory-gateway/tokens/<container>`,
   0600 root, never printed or committed). The gateway sees only hashes (`tokens.hashed`, handed to the
   unit as a systemd credential). Rotate one by deleting its file and redeploying.
3. **Only `claude-3` may submit**, and only the `all-local` profile. `claude` and `claude-2` hold
   read-only tokens. Duet's reads and submits go through `claude-3`. The profile ceiling is a constant in
   `gateway.py` (`ALLOWED_PROFILES`); `GATEWAY_PROFILES` can only narrow it, and a test proves
   `hybrid` is refused. The submit/read split is the `scope` the playbook writes per token.
4. **Known standing copy of the Fabro admin token.** The gateway host holds the shared `fabro/dev-token`
   in `/opt/ai-stack/factory-gateway/gateway.env` (0600 root; the unit runs as a dynamic user and reads
   only the credential it is given). Source of truth stays 1Password (`op://pi-cluster/fabro/dev-token`,
   resolved by `deploy-ai-stack.sh`); it is never in git or in a container env. Accepted for the trial.
   **Plan to remove it:** scoped Fabro tokens if Fabro grows them, or a GitHub App plus a gateway-side
   credential that can only create runs; revisit when the gateway moves in-cluster.

## Wiring (beelink-ansible PR)

`files/factory-gateway.service` (systemd, `DynamicUser`, `ProtectSystem=strict`), tokens minted and
hashed in `playbooks/50-ai-stack.yml`, the code checked out from pi-cluster `main` (so only
PR-merged gateway code runs), `ufw` allows the Docker bridges to :9120 only, and `FACTORY_GATEWAY_URL`
+ `FACTORY_GATEWAY_TOKEN` in the three claude compose blocks (`http://host.docker.internal:9120`).
Audit: `journalctl -u factory-gateway` (JSON lines: caller, route, code, `user_said`).

## Status

Built and locally tested: gateway (26 checks, fake Fabro + fake `submit.sh`), client (stub gateway),
playbook syntax check and the token-hash template. **Unverified until it runs:** the gateway against
the real Fabro API (run-status `kind` values are guessed from `report.py`; an unknown value counts as
busy, so the failure is "refuses", not "double-submits"); the host's python3 being >= 3.11 (`submit.sh`
uses `tomllib`); the exact 1Password path `fabro/dev-token` field name; the image build; a live
session loading the skill and asking first; Duet relaying the question over Remote Control.
