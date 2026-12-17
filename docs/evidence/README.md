# Evidence summary

This page summarizes what has been verified. The raw logs stay private (outside the repository) because
they hold host details and run metadata. Each row names the commit it was measured at. A row is current
only for code that has not changed since that commit.

Status words: **verified** (run and passed at the named commit), **stale** (passed earlier, but relevant
code has changed since, so it must be re-run), **blocked** (needs an action outside this machine), and
**not run**.

## Current (code commit `cf5d765`, 17 Dec 2026)

Every row below was run at `cf5d765` with a clean tree. Container images in the cluster carry the label
`org.opencontainers.image.revision=cf5d765`. Commits after `cf5d765` change documentation only.

| Check | Result | Status |
| --- | --- | --- |
| Clean clone (`git clone --no-local`, no `.env`, `npm ci`) | 192 tracked files; typecheck, lint 7/7, workflow policy 34 + manifests 37, routes-check 40 operations with 0 problems, no OpenAPI drift, unit 92/92, integration 14/14, contract 16/16 | verified |
| Local HA profile (9 processes) | routes-check `--live` 0 problems, integration 14/14, contract 16/16, schema check, readiness isolation with Replication's and Auth's database down | verified |
| Local recovery drill | storage-2 loss: DOWN 15.96 s after the last heartbeat, 4 repairs, byte-exact downloads, stale-copy cleanup (4/4) | verified |
| Kubernetes gate, clean state (`k8s-gate.mjs`) | 50/50: zero failed requests during pod deletions and scaling 2→4→2, restarts, PVC persistence, readiness exclusion; storage-pod loss with one DOWN transition across both Registry pods 15.05 s after the last heartbeat, 4 repairs, rejoin with a new epoch, stale copies cleaned | verified |
| Kubernetes gate, backlog state | 50/50 twice: after a VM restart (200 open repair tasks left at the start; 3,321 right after the restart), then again with 12,956 queued NODE_DOWN tasks; DOWN 15.1-15.2 s after the last heartbeat and the test file's 4 repairs done in each run | verified |
| Monitoring and chaos drill | 10/10: Prometheus scraped all 11 application pods; injected latency and errors, the node loss (one DOWN transition) and ~399 repairs were visible in the metrics; under-replicated chunks peaked at 390 and returned to 0; placement for files created in the drill 1067/1068/735 (storage-2 was down for part of it) | verified |
| Staging rollback rehearsal (local Minikube) | a candidate whose Metadata never became Ready failed as designed; the baseline bundle was restored, digests verified, a seeded file read back byte-exact and the smoke checks passed (23/23) | verified locally; it does not replace a CI run |
| Demonstration rehearsals (`docs/runbooks/demo.md`, commands as written) | two full rehearsals: every command exit 0, including the extended flow (restart, container exit, readiness, persistence); the lab, the state file and the repair queue were clean afterwards. The owner's own demonstration is still to come | verified (rehearsal) |
| `actionlint` 1.7.7 on the workflow | 0 errors | verified |
| Log redaction | none of 37 secret values (local and cluster), no JWT, no bearer value and no test password in 37,851 log lines from 25 sources, including every pod; HTTP metrics use 21 route templates, no IDs | verified |
| Public tree | no secrets, no `.env`, no data or sample uploads, no coursework documents, no student details; `secret.yaml` files hold placeholders only | verified |
| GitHub Actions pipeline | not run: no remote repository yet | blocked (owner action) |

## Defects found by these runs (each fixed test-first; the failing runs are kept)

| Found by | Defect | Fix |
| --- | --- | --- |
| Demo command `--steps storage-loss` on its own | the step crashed without the demo file and left Metadata at 3 replicas | `2618ed3`: the gate restores the lab after every run and refuses such a step with a clear message |
| Grafana replica panel after the monitoring drill | placement rotated by chunk number, so single-chunk files never reached storage-2 (27 of ~2,930 replicas) | `3939df1`: rotate by chunk id (unit test 30/30/0 → 20/20/20; lab 382/382/382) |
| Demo rehearsal monitoring check | the first DOWN after a Registry pod start was invisible to `increase()`: the labelled counter appeared at 1 | `cf5d765`: every node's series is created at 0 |
| Security review | a Storage pod holding the shared token could register or heartbeat as another node | `f3f9d47`: source-address check (403 `IDENTITY_MISMATCH`) |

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
- **Load and latency at scale.** Each monitoring drill ran about 1,300 uploads and 2,700 downloads on a
  laptop with 2.6 GB for the cluster. No throughput, tail-latency or capacity claim is made.
- **The real pipeline.** Stages 5-8 (push to GHCR, staging from registry digests, the release tag) need
  GitHub. The local rehearsal used the same scripts but not the hosted runners or the registry.
- **TLS and external clients.** All traffic is plain HTTP through port-forwards.
