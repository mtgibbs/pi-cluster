# beelink-deploy — Beelink AI-stack deploy runner (PHASE 0: look, never apply)

Design of record: `mtgibbs/beelink-ansible` `docs/design/deploy-runner.md` (§4, §4.1, §4.2, §4.6, §5, §8, §9).
Decided 2026-12-07: free GitHub plan, no branch protection, so **the only trust anchor is an SSH-signed annotated
`deploy/*` tag** that git verifies against `policy/allowed_signers`. The runner never trusts `main`.

## What it does (every 5 min, `beelink-deploy-check`)
1. `DEPLOY_PAUSED` (ConfigMap `beelink-deploy-control`, `ssa: IfNotPresent`) is `true` → stop, before any network.
2. `git ls-remote --tags` for `deploy/*`; nothing new → no-op.
3. For each new tag: annotated + `git verify-tag` against `allowed_signers` (namespace `git`) + the signed
   payload's own name equals the ref (no replay) + commit is an ancestor of `origin/main` + not a tag it already
   recorded at a different commit (`state.json` on the PVC). Anything else is **refused** and sent to ntfy once.
4. Class + tags from the diff against the last checked/baseline sha (`policy/classes`); class X (guardrails)
   refuses, class A is a no-op.
5. `ansible-playbook playbooks/50-ai-stack.yml --check --diff --tags <class tags>`: vars from a 0600 file built
   from the mounted Secrets, `-e ansible_host=192.168.1.70`, pinned `known_hosts`, output scrubbed of every
   secret value. One JSON audit record per decision on stdout (Loki) + ntfy.
6. `beelink-deploy-drift` (03:00 CT) re-verifies the last accepted tag and `--check`s the whole tag set.

There is **no apply path**: `DEPLOY_MODE=check` is hard-coded in the CronJob and the script refuses to start
otherwise; its one `ansible-playbook` call carries `--check`; `scripts/beelinkdeploy/test_runner.sh` asserts both.

## Files
| | |
|---|---|
| `policy/` | Flux-reviewed policy (ConfigMap `beelink-deploy-policy`): `allowed_signers`, `known_hosts`, `classes`, `window`, `required_vars`, repo/ntfy/host settings. Never in the repo being deployed. |
| `external-secret-vars*.yaml` | The 28 `op://` extra-vars of `deploy-ai-stack.sh` (23 `pi-cluster` + 5 `homelab-agent`) + QNAP key. `scripts/beelinkdeploy/check-vars-contract.sh [deploy-ai-stack.sh]` keeps them equal to `policy/required_vars` (and to the script). |
| `external-secret-creds.yaml` | deploy SSH key, read-only GitHub token (both **new items**), ntfy password (reused). |
| `networkpolicies.yaml` | default-deny + DNS, GitHub 443 (non-RFC1918), ntfy, `192.168.1.70:22` only. |
| `cronjob-*.yaml` | `suspend: false` (enabled). They exit immediately while `DEPLOY_PAUSED=true`. |
| `scripts/beelinkdeploy/` | Runner script, tests, Dockerfile (`ghcr.io/mtgibbs/beelink-deploy-runner`), CI workflow `build-beelink-deploy-runner.yml`. |

## Enabling it (human steps; nothing here is guessed or minted for you)
1. **1Password, vault `pi-cluster`:** create `beelink-deploy-ssh` (field `private-key`, a new ed25519 key) and
   `beelink-deploy-github` (field `token`, fine-grained PAT, repo `mtgibbs/beelink-ansible` only, Contents: read).
2. **`policy/allowed_signers`:** paste your SSH signing *public* key (`matt namespaces="git" ssh-ed25519 ...`).
3. **beelink-ansible:** write + apply `playbooks/05-deploy-user.yml` (user `deploy`, NOPASSWD sudo, the new
   public key in `authorized_keys` with `from="<Pi 5 node IPs>"`, no-pty/forwarding options).
4. **`policy/known_hosts`:** pin the Beelink host key (`ssh-keyscan -t ed25519 192.168.1.70`, verify on the box).
5. Optional `policy/baseline_sha`: the commit currently deployed (else the first tag is class D).
6. Make the GHCR package `beelink-deploy-runner` public (or add `ghcr-pull-secret`).
7. PR: set `suspend: false` on both CronJobs. Then un-pause:
   `kubectl -n beelink-deploy patch cm beelink-deploy-control --type merge -p '{"data":{"DEPLOY_PAUSED":"false"}}'`
8. Deploy = `git tag -s deploy/YYYYMMDD-N <sha-on-main> && git push origin deploy/YYYYMMDD-N` (needs
   `git config gpg.format ssh`). Phase 0 will answer with a `--check --diff` result on ntfy, never an apply.

Kill switch: step 7's patch with `true` (the ConfigMap is `ssa: IfNotPresent`, so Flux does not revert it). Do not rely on `kubectl patch cronjob ... suspend`: Flux reverts it to git on the next reconcile.
