# ADR-010: Extract the Software Factory to Its Own Repository

## Status
Accepted — phases 0–2 done 2026-11-30 (phase 2 pins by compatibility, below); phase 3 open

## Date
2026-11-30

## Context

The software factory (`factory/`) turns a problem into a reviewed PR: n8n hands a request to the
`factory-intake` service, the intake starts a Fabro run, a spec writer and builder do the work, judge
panels and deterministic gates check it, and the run opens a PR for a person to review. It went live end
to end on 2026-11-30: run `01M8QAHB` built role-split step 1 and opened `mtgibbs/pi-cluster-mcp#63`
("would merge", class B).

It lives in pi-cluster, which costs three things:

1. **It can never work on pi-cluster.** `factory/submit.py` refuses `mtgibbs/pi-cluster` as a target
   ("pi-cluster is never a factory target while the factory lives in it"), because a factory that edits
   its own repo could edit what judges it. So pi-cluster, the repo with the most work, is the one target
   it is barred from.
2. **Its changes are mixed into the cluster's history.** The factory iterates fast (the spec writer
   prompt changed three times on 2026-11-30, the intake shipped 0.1.0 → 0.1.3 the same day), and its
   PRs share a review queue and a CI with cluster changes.
3. **Its seams are implicit.** Some pi-cluster files read factory internals directly (below), which works
   only because both sit in one tree.

ADR-008's rule is to extract a framework when a second consumer exists. pi-cluster is that second target,
and the address is what blocks it, which is the "gated by accident of address" lesson from the harness
extraction (ADR-008, precedent).

The factory is already mostly self-contained: about 3.7k lines of code (`steps.py`, `submit.py`/`.sh`,
`classify.sh`, `models.toml`, one workflow `factory/mcp/`, `targets/`, `evals/`, `test/`, the intake
service), 25 commits since 2026-11-20.

## Decision

Extract `factory/` to its own public repository, **`mtgibbs/fabro-factory`**, with history. (Name: Matt, 2026-11-30.) pi-cluster keeps
only the deploy layer, the same split as new-horizons and the harness.

| Moves to `mtgibbs/fabro-factory` | Stays in pi-cluster |
|---|---|
| `factory/` in full (code, workflows, prompts, targets, evals, tests) | `clusters/pi-k3s/fabro/` — Fabro server, its `settings.toml` (model list, environments), the intake Deployment, ExternalSecret, NetworkPolicy, image automation |
| the intake service, its Dockerfile, `build-factory-intake.yml` | the n8n workflows: `factory-request`, `factory-result`, the factory nodes of `agent-alert` |
| `docs/design/factory-intake.md` | the 1Password items and secret wiring (`factory-intake/token`, `fabro/dev-token`, `fabro/litellm-key`) |
| `factory/test/loop-control.py` and the evals | `docs/agent-sandbox-n8n.md` (the n8n import runbook) |

The factory must never target itself: the self-target rule moves with it as "never `mtgibbs/fabro-factory`",
and pi-cluster stops being forbidden (phase 3).

## The seams, and how each is cut

Each is cut **in place first**, so the move itself is a mechanical copy.

### 1. n8n tests read factory internals
`clusters/pi-k3s/n8n/workflows/test/factory-intake.test.js` reads `factory/targets/pi-cluster-mcp.toml`
(lock-step on `accepts`), and runs `factory/intake/service.py dry-run` on the n8n output.

**Cut:** the factory publishes a **contract** directory, generated from its sources and checked in:

```
factory/contract/
  VERSION                 # = the intake image version it ships with
  targets.json            # every target: name, repo, accepts[], origins[]
  request.schema.json     # the intake envelope (render.validate, as JSON Schema)
  golden/agent-plan.json  # one envelope the n8n Factory Requests node must produce from a fixture plan
  models.json             # every model alias any profile uses, and the Fabro environment ids
```

The factory's own tests prove the intake accepts `golden/*.json` and that `contract/` matches its sources.
pi-cluster vendors a pinned copy (`clusters/pi-k3s/n8n/workflows/vendor/factory-contract/`), and the n8n
test checks its output against `golden/agent-plan.json` and `targets.json`, not against factory code. A
pi-cluster check fails if the vendored `VERSION` differs from the intake image tag in
`clusters/pi-k3s/fabro/intake/deployment.yaml`, so the contract can't drift from what is deployed.

### 2. Model aliases in two files
`factory/models.toml` names model aliases; Fabro's `settings.toml` (pi-cluster) must list each one with
its price. **Cut:** pi-cluster checks that every alias in the vendored `models.json` is in
`settings.toml`, and that the environment ids exist in the bootstrap's environment list.

### 3. The intake image
The `ghcr.io/mtgibbs/factory-intake` package is linked to pi-cluster; another repo can push to it only
after a person grants that repo access in the package's GitHub settings, which is a UI step.
**Cut:** the new repo publishes **`ghcr.io/mtgibbs/fabro-factory/intake`** (a new name, no UI step), and
pi-cluster's ImageRepository/ImagePolicy point at it. The old package is left in place until the move is
proven, then deleted by a person.

### 4. review-hub
`steps.py` reads review-hub's check names, its GitHub App slug (`empty-gibbs`) and its report-card marker
from GitHub. That is already a remote contract and works across repos unchanged. **Cut:** document it
in the factory's README as an external dependency, with the marker and slug it relies on.

### 5. CI coverage
pi-cluster's CI runs only `factory/test/intake.test.py` (in the image build). `panel.test.py` and
`classify.test.sh` run by hand. The new repo's CI runs every factory test on every PR.

## Phases

Each phase is one PR (or a short series) and ends with everything working.

0. **Seams in place (pi-cluster).** Add `factory/contract/` with a generator and a check; switch the n8n
   test to the contract; add the alias/environment check; document review-hub. No behaviour change.
1. **Create `mtgibbs/fabro-factory`.** `git filter-repo` over `factory/`, `docs/design/factory-intake.md` and
   `.github/workflows/build-factory-intake.yml`, history kept; CI runs every factory test; the build
   publishes `ghcr.io/mtgibbs/fabro-factory/intake`. The README carries the review-hub contract and the
   self-target rule.
2. **Cut over pi-cluster.** Point image automation at the new image (same tag scheme); vendor the
   contract at that version; delete `factory/` and `build-factory-intake.yml`; update pointers
   (`CLAUDE.md` service index, `clusters/pi-k3s/fabro/README.md`, `docs/agent-sandbox-n8n.md`).
   Verify: the intake rolls onto the new image, and one intake request runs end to end.
3. **pi-cluster as a target** (its own design). A second workflow for a manifests repo: kustomize build,
   kubeconform, `scripts/check-generated-docs.sh`, no `npm`. `targets/pi-cluster.toml`. Every change is
   applied by Flux on merge, so a person reviews every PR, as everywhere else. The classifier needs
   manifest rules before the first run.

## Phase 2 as built: compatibility, not equality

Flux image automation keeps auto-deploying the intake, so the deployed version can run ahead of
pi-cluster's pinned contract. (Matt, 2026-11-30: check compatibility, keep auto-deploy.)

- fabro-factory releases are immutable: a release is a bump of `factory/intake/VERSION`, the build
  refuses a version that is already tagged, and tags the commit `intake-v<VERSION>`.
- `scripts/check-factory-contract.sh` fetches the contract at the DEPLOYED version's tag and requires:
  the same request schema, every target n8n routes still present with the same `accepts` and no fewer
  origins, and every model alias and environment the deployed factory needs configured in Fabro. It runs
  on every PR and on every push to main (image automation commits straight to main), and fails closed
  if the tag can't be fetched.
- A breaking release re-pins with `scripts/vendor-factory-contract.sh <version>` and fixes what breaks,
  in one PR.

## Consequences

- The factory can take pi-cluster work (phase 3), and its own changes stop sharing pi-cluster's queue.
- Prompt and code changes ship from the factory repo alone; image automation already deploys them.
- A change that spans both (a new target, a new request field) becomes two PRs, joined by the contract
  version. That is the cost, and the contract is what keeps it honest.
- The factory's evals hold real spec packets from `pi-cluster-mcp`. Both repos are public, so moving them
  publishes nothing new.

## Open questions

- Whether Fabro's own deploy (`clusters/pi-k3s/fabro/`) should follow later, as a factory-owned Helm
  chart or kustomization that pi-cluster consumes. Not now: Fabro is cluster infrastructure today.
- Phase 3's classifier rules for manifests, and which pi-cluster paths the factory may never touch
  (secrets, Flux bootstrap, its own deployment).

## Alternatives considered

- **Wait for more runs first.** It has proven itself once. But the iteration happens in prompts and
  code that move to the new repo whole, and deploys are already automatic, so moving does not slow
  iteration; and every month in place adds more implicit seams to cut.
- **Keep it here and lift the self-target rule.** Rejected: the rule protects judges from the thing they
  judge. A factory that can edit its own gates in the repo it runs from is the failure ADR-008's seam
  exists to prevent.
