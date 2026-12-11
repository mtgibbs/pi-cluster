# Attaching to the coding harnesses (runbook + 2026-12-02 diagnosis)

## What "harness attach" is

`scripts/harness` (symlinked as `~/.local/bin/harness`) is two hops collapsed into one:
`ssh beelink-ai` → `docker exec -it <container> tmux attach -t main`. The interactive Claude/Codex/qwen
containers are **Docker Compose services on the Beelink** (`beelink-ansible`, `/opt/ai-stack`), not
Pi workloads: no ports, no ingress, read-only rootfs, uid 1001, state in `/srv/coding-harness-*-data`.

The Pi side (`clusters/pi-k3s/harness-fleet/`) is a different thing: a **headless dispatcher** that
launches one-shot `loop-executor-opencode` Jobs (qwen, no Claude Code, no tmux, nothing to attach to;
`count/jobs.batch: 2`). `clusters/pi-k3s/harness/` is only the run-status board. Neither carries an
interactive Claude session, so the attach flow never touches them.

| target | container | caps | home |
|---|---|---|---|
| `claude` | coding-harness-claude | 4g / 2 cpu | `/srv/coding-harness-claude-data` |
| `claude2` | coding-harness-claude-2 | 2g / 1 cpu | `/srv/coding-harness-claude-2-data` |
| `claude3` | coding-harness-claude-3 | 2g / 1 cpu | `/srv/coding-harness-claude-3-data` |
| `codex` | coding-harness-codex | 2g / 1 cpu | `/srv/coding-harness-codex-data` |
| `qwen` (alias `opencode`) | coding-harness-qwen | 4g / 2 cpu | `/srv/coding-harness-qwen-data` |

## What was broken (found 2026-12-02, read-only)

- Transport was fine: `ssh beelink-ai` works, all containers Up, tmux `main` present in each.
- **Claude Code's OAuth access tokens in `claude` and `claude2` expired months ago** (about 72 and 124
  days). `claude auth status` still prints `loggedIn: true`: it reads the stored file and does not prove the
  token works. The in-container daemon that refreshed tokens last logged on 2026-08-29 and did not survive
  the container recreate (2026-11-30). A session starts, then fails on the first model call.
- CLIs were stale (claude-code 2.1.247 vs 2.1.334, codex 0.150.1 vs 0.173.0, opencode, gh, uv): five
  Renovate PRs in `beelink-ansible` open since August. Superseded by `beelink-ansible` `feat/harness-revive`.
- Not verified (the homelab MCP servers returned OAuth 404 on `/register` in that session): Flux state of
  `harness` / `harness-fleet`, and whether `harness_github_pat` / `harness_litellm_key` still work.

## Runbook

```bash
harness status                 # health + what each agent is doing
harness login claude           # prints a URL; open it, approve, paste the code back (once per instance)
harness attach claude          # then run `claude` in the tmux window
harness attach claude2
harness attach claude3
```

`harness login` runs `claude auth login --claudeai` inside the container's own TTY: the credential is
written to that instance's `$HOME` volume and never crosses chat or the laptop. Each instance holds its
own login (same Max subscription, so all share one usage pool). Detach with `Ctrl-b d`; sessions keep running.

Rebuilding the claude containers kills a session mid-task, so they are excluded from
`--tags harness-images` by default; with nobody attached:

```bash
./scripts/deploy-ai-stack.sh --tags harness-images \
  -e '{"harness_rebuild_services":["coding-harness-claude","coding-harness-claude-2","coding-harness-claude-3"]}'
```

A new `coding-harness-claude-3` service is created by a plain `./scripts/deploy-ai-stack.sh` (no tag).

## Capacity

Beelink: 30 GiB, about 19 GiB available with the model loaded. Claude instances idle at tens of MiB and
work at about 1 GiB. All five containers at their caps (4+2+2+2+4 GiB) fit beside the LLM backends in
family mode; in work mode (one ~85 GB model) remember the 2026-07-14 OOM lesson and don't run all three
Claude instances heavily at once. Pi-side headless fleet: pi5-worker-2, 2 Jobs max, 2 CPU / 2 Gi each.

## The opencode instance (`harness attach opencode`)

`opencode` is an alias for `qwen` (coding-harness-qwen): opencode against LiteLLM `hot-coder`.

| | laptop `oc` | remote container |
|---|---|---|
| version | v2.4.3 | 1.18.23 pinned (1.19.6 in beelink-ansible#58; the laptop is on a newer major, not bumped to match) |
| provider | `beelink` via `https://ai.lab.mtgibbs.dev/v1`, key from Keychain/1Password through `oc` | same provider via `http://litellm:4000/v1`, key `HARNESS_LITELLM_KEY` from env |
| models | `hot-coder`, `qwen3-coder-30b` | both (30b alias added in beelink-ansible#58) |
| tools | skill/task/todowrite off | same |
| MCP | role servers via the repo's config | six role/kiwix/local-llm servers, read-only keys, from env |
| agents | `ops` (project `.opencode/agents/ops.md`) | present: the container's pi-cluster clone carries it |
| permissions | edit/bash `ask` (global) | `allow` (PR-gated unattended loops) |

The claude harnesses (`claude`, `-2`, `-3`) are different: their entrypoint merges the four `homelab-*` role servers
(read-only keys from the `MCP_*_KEY` env vars, no key on disk) into `/home/agent/.claude.json` every boot
(beelink-ansible#80). Before that they had none, and a stale pre-role-split `homelab` entry in an unpulled
pi-cluster clone produced `Dynamic Client Registration rejected (HTTP 404): Cannot POST /register` (empty key, 401,
OAuth fallback). Fix a stale clone with `git pull`.

Skipped on purpose: `instructions` pointing at `/Users/mtgibbs/.config/opencode/memory/*` (Mac paths, personal
memory); the Keychain-first `oc` launcher; the laptop's `@opencode-ai/plugin` node_modules; `~/.local/share/opencode`
(session DB and any `auth.json`, never copied). Secret-bearing entries in the laptop config: only
`provider.beelink.options.apiKey`, an env reference to `OPENCODE_QWEN_KEY`; the remote already gets the same
`opencode-coder` role key as `HARNESS_LITELLM_KEY`, so nothing new to supply.
