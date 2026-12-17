# CI/CD pipeline

`.github/workflows/pipeline.yml` defines eight ordered stages. Stages 6 and 7 share one job so that
the cluster stays up from deploy to rollback. See ADR 0012 for the design.

| # | Job | Runs on | Gate |
| --- | --- | --- | --- |
| 1 | `lint` | every PR, push to main, dispatch | `npm ci`; the project lint (7 rules, including LF formatting); `tsc --noEmit`; the workflow policy (35 checks, including bash with `pipefail` for every step); manifests plus the static API drift check (38 checks); `npm audit` of runtime dependencies |
| 2 | `unit` | same | one job per service, each with its own private database container; JUnit reports kept as artifacts; `fail-fast` blocks later stages |
| 3 | `integration` | same | four Postgres containers and nine Node processes, including 3 Storage nodes. Checks the live OpenAPI against `contracts/` and `routes-check`, the upload/download flow with SHA-256 (14 tests), the route contract (every one of the 39 mandatory route instances plus X01 on a success and a failure path, each response checked against its service's OpenAPI document; 16 tests), storage-node loss and recovery (4 tests), and `gate-ops`. Every step has a timeout, and the job cleans up only its own processes and containers |
| 4 | `build` | same | five images built from one SHA (`REVISION` label = commit), exported with `docker save` plus `sha256sum` |
| 5 | `push` | manual dispatch on main | the token has `packages: write` in this job only. The job verifies the archive checksums, then loads and pushes the same archives and writes `images.lock.json` with the registry digests |
| 6+7 | `staging` | manual dispatch on main | an ephemeral Minikube (`minikube` binary checked against its published SHA-256) and a read-only GHCR pull credential. Runs `scripts/ci/staging.mjs`: deploy the baseline, smoke, seed a file, deploy the candidate by digest, smoke, and roll back on failure. Uploads sanitized diagnostics |
| 8 | `tag` | dispatch with `mode=release` | runs in the protected `release` environment and is the only job with `contents: write`. Refuses drill bundles, existing tags and any candidate that did not pass. Attaches the bundle, image lock, test summary and `SHA256SUMS` |

Pull requests run stages 1–4 with a read-only token and no secrets. No job is triggered by tags or
releases, so creating a release cannot start another run. Each third-party action is pinned to a full
commit SHA. Workflow inputs reach scripts only through `env`, never as `${{ }}` inside a script.

## Smoke (stage 7)

`node scripts/k8s-gate.mjs --steps inventory,flow,cleanup` runs inside the cluster from a probe pod,
through the real Services. It checks:

- Workloads: four 2-replica APIs, three storage pods, four private databases and seven bound PVCs.
- Registry: three storage nodes UP under their ordinal DNS names.
- Data path: register and login, then a 5 MiB fixture uploaded as 6 chunks × 2 replicas and downloaded
  byte-exact (SHA-256).
- Cleanup: delete the file, after which it reads 404 and all 12 replicas are gone from the storage
  nodes.

## Local commands

```powershell
npm run ci:static
```

The command above runs the stage-1 policy and manifest checks. To rehearse the rollback on the lab
cluster, build two image sets and load them into Minikube, then run the commands below in this order.
The tags are examples; `.release/` is git-ignored.

```powershell
node scripts/ci/release.mjs lock-local --tag base-abc1234 --out .release/r/base.lock.json
```

```powershell
node scripts/ci/release.mjs lock-local --tag cand-abc1234 --out .release/r/cand.lock.json
```

```powershell
node scripts/ci/release.mjs render --lock .release/r/base.lock.json --out .release/r/baseline
```

```powershell
node scripts/ci/release.mjs render --lock .release/r/cand.lock.json --out .release/r/candidate --unready metadata
```

```powershell
node scripts/ci/staging.mjs --baseline .release/r/baseline --candidate .release/r/candidate --work .release/r/work
```

## Remote runs

The owner approved publishing on 17 Dec 2026. The steps below were followed (no reviewers or branch
protection: see step 2); run links are in
[docs/evidence/README.md](evidence/README.md).

1. Create a private repository, add it as `origin` and push `main`.
2. Protect `main`. Create the environment `release` with the owner as a required reviewer.
   On a private repository under GitHub Free, both are refused (HTTP 403 for branch protection and
   rulesets, HTTP 422 for required reviewers). What remains: the repository is private with one
   collaborator, stages 5-8 start only from a manual dispatch on `main`, and `release` accepts
   deployments from `main` only. With GitHub Pro (or a public repository) add both protections.
3. Run `pipeline` from the Actions tab with `mode=rollback-drill`. The expected result is a red run,
   with `staging-summary.json` showing `CANDIDATE_FAILED` and `rescued: true`, and no tag.
4. Run `pipeline` with `mode=release` and `version=v1.0.0` (and approve the `release` environment where reviewers are available). The
   expected result is a green run, a `v1.0.0` release with the bundle, and five GHCR digests.
5. Run `mode=rollback-drill` again. This time the baseline is the `v1.0.0` bundle downloaded from the
   release.

Record the run URLs for steps 3–5. They are the evidence for CI5–CI9. Local checks do not prove
those rows.
