# Evidence summary

This page summarizes what has been verified. The raw logs stay private (outside the repository) because
they hold host details and run metadata. Each row names the commit it was measured at. A row is current
only for code that has not changed since that commit.

Status words: **verified** (run and passed at the named commit), **stale** (passed earlier, but relevant
code has changed since, so it must be re-run), **blocked** (needs an action outside this machine), and
**not run**.

## Current (commit `1ee2d23`, 15 Dec 2026)

| Check | Result | Status |
| --- | --- | --- |
| Clean clone (`git clone --no-local`, no `.env`, `npm ci`) | typecheck, lint 7/7, workflow policy 34 + manifests 27, routes-check 40 operations with 0 problems, no OpenAPI drift, unit 81/81, integration 14/14, contract 16/16 | verified |
| Route contract | all 39 required route instances plus X01, each on a success and a failure path; every status documented and every JSON body valid against its OpenAPI document; request ID echoed | verified |
| Security review | ownership, input bounds, credentials, redaction, races, resource limits. Three resource findings fixed with tests written first (`c79a7a9`, `a56f9a7`, `1ee2d23`). Four findings open (see `SECURITY.md`) | verified (review) |
| Log redaction | none of the 11 secret values, no JWT, no bearer value and no test password in 23,430 log lines, which include the integration and contract runs at this commit | verified |
| Public tree | 151 tracked files and 43 commits: no secrets, no `.env`, no data or sample uploads, no coursework documents; only placeholders in templates | verified |

## Earlier results

| Check | Result | Commit | Status |
| --- | --- | --- | --- |
| Database schema (`npm run schema:check`) | required columns, keys, uniques, foreign keys and checks in 4 PostgreSQL databases and 3 Storage catalogs; a negative control fails as intended | `cedc90f` | verified (migrations unchanged since) |
| Diagrams D01-D13 | 13 diagrams checked against the code; re-rendering reproduces the SVGs byte for byte | `e179320` | verified |
| Kubernetes gate (`k8s-gate.mjs`) | 50/50: zero failed requests during pod deletions and scaling 2→4→2, restarts, PVC persistence, readiness exclusion; storage-pod loss with one DOWN transition across both Registry pods 15.6 s after the last heartbeat, 4 repairs, rejoin with a new epoch, stale copies cleaned | `5bbd0c8` | stale: M8 changed the services; images must be rebuilt and the gate re-run |
| Local recovery drill | storage-2 loss: DOWN 15.15 s after the last heartbeat, repairs, byte-exact downloads, stale-copy cleanup | `5bbd0c8` | stale for the same reason |
| Monitoring drill | 10/10 in Minikube: Prometheus scraped all 11 application pods; injected latency and errors, the node loss and 113 repairs were all visible in the metrics; under-replicated chunks returned to 0. Three earlier failed runs are kept, and their root cause was fixed | `36c9eee` | stale for the same reason |
| Staging rollback rehearsal (local Minikube) | a candidate failed as designed; the baseline digests were restored and verified, the seeded file read back byte-exact, and the smoke checks passed (23/23) | `2971a9f` | verified locally; it does not replace a CI run |
| GitHub Actions pipeline | not run: no remote repository yet | none | blocked (owner action) |
| `actionlint` on the workflow | not run | none | blocked (needs approval for the corrected command) |

## What a single-node Minikube cannot prove

These guarantees are designed and tested at the process level, but this lab cannot demonstrate them:

- **Independent machine failure.** All pods share one node, one kernel and one Docker daemon. Losing a
  pod is tested; losing a machine, a power supply or a zone is not.
- **Disk independence.** The seven PVCs are directories on one host disk. Two replicas of a chunk on
  "different" Storage pods would be lost together if that disk failed.
- **Network partitions.** Every pod talks over one virtual bridge. Split-brain, asymmetric partitions and
  packet loss between nodes were not exercised. The fencing (epochs, leases, conditional writes) is
  covered by unit and race tests, not by a partitioned network.
- **Scheduling and anti-affinity.** With one node, the scheduler cannot spread replicas, so placement
  rules across nodes were not observed.
- **Load and latency at scale.** The monitoring drill ran about 1,360 uploads and 2,730 downloads on a
  laptop with 2.6 GB for the cluster. No throughput, tail-latency or capacity claim is made.
- **The real pipeline.** Stages 5-8 (push to GHCR, staging from registry digests, the release tag) need
  GitHub. The local rehearsal used the same scripts but not the hosted runners or the registry.
- **TLS and external clients.** All traffic is plain HTTP through port-forwards.
