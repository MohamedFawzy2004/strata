# STRATA | Final demonstration and submission
**CSE272 - Parallel & Distributed Systems**  
**Mohamed Ahmed Fawzy Abdelsaid | 22100881**  
Individual project | 18 December 2026

## Start here

- [Project report](CSE272-Strata.pdf) and [editable presentation](STRATA_CSE272_Presentation.pptx).
- [Source and architecture](README.md), [setup and live commands](DEMO.md), and [verified results](RESULTS.md).
- [Full Grafana screenshot](DEMO_EVIDENCE/Grafana_2026-12-17.png).
- Source code, tests, OpenAPI contracts, Docker, Kubernetes, monitoring, GitHub Actions, and all 13 technical diagrams are in `strata/`.
- GitHub: [submission branch](https://github.com/MohamedFawzy2004/strata/tree/cse272-submission), [release v1.0.0](https://github.com/MohamedFawzy2004/strata/releases/tag/v1.0.0). Repository access is required for live GitHub pages.

## Section 9: all eight required demonstration items

| Requirement | Show during the live demo | Recorded result | Presentation slide | Offline evidence |
|---|---|---|---:|---|
| File upload | Run inventory,flow; show HTTP 201 | 5,242,897-byte upload and byte-exact download | 4 | [Kubernetes gate](DEMO_EVIDENCE/01_Kubernetes_gate.txt) |
| Chunk distribution across 3 storage nodes | Show six chunk replica pairs and three Ready storage pods | 12 02 01 12 02 01 (0, 1, 2 are storage-node ordinals) | 4 | [Kubernetes gate](DEMO_EVIDENCE/01_Kubernetes_gate.txt) |
| Node failure | Run storage-loss; watch storage-2 disappear | StatefulSet scaled from 3 to 2; storage-2 DOWN | 5 | [Kubernetes gate](DEMO_EVIDENCE/01_Kubernetes_gate.txt) |
| Auto re-replication | Show completed NODE_DOWN tasks and SHA-256 | Four affected chunks repaired at 18.9 s after scale-down; byte-exact download while node absent | 5 | [Kubernetes gate](DEMO_EVIDENCE/01_Kubernetes_gate.txt) |
| Metrics spike (Grafana) | Watch latency, errors, membership and under-replicated chunks | Under-replicated peak 390, returned to 0; ~399 repairs estimated | 7 | [Grafana screenshot](DEMO_EVIDENCE/Grafana_2026-12-17.png), [monitoring log](DEMO_EVIDENCE/02_Monitoring_chaos.txt) |
| Chaos injection | Run monitoring; show active rules and metrics | storage-1: 400 ms latency; storage-0: 30% errors; 45 s TTL; rules cleared | 7 | [Monitoring log](DEMO_EVIDENCE/02_Monitoring_chaos.txt) |
| CI pipeline run | Open successful v1.0.0 run and intentional rollback drill | All 8 stages green; failed candidate restored prior release | 9 | [Release run](DEMO_EVIDENCE/03_CI_release.txt), [rollback](DEMO_EVIDENCE/04_CI_rollback.txt) |
| Kubernetes scaling | Run scaling; show 2 to 4 to 2 Metadata pods and results | 431 authenticated reads, 0 failures | 6 | [Kubernetes gate](DEMO_EVIDENCE/01_Kubernetes_gate.txt) |

All eight items have recorded implementation/test evidence. The measurements are from 17 December (Cairo time), not a fresh run on 18 December. The real demonstration is still required. Docker was offline during the 18 December packaging review, so the cluster was not re-executed then. Values during a new live run may differ.

## Live demonstration sequence (PowerShell)

1. Start Docker Desktop, then start the existing dedicated profile with `minikube -p strata start`. Follow DEMO.md if this is a clean machine. Run all application commands below from `strata/`.
2. Confirm `kubectl --context strata -n strata get pods` shows 15 Ready application/database pods. Check `kubectl --context strata -n strata-monitoring get pods` for the two monitoring pods.
3. In a second terminal, start the read-only Grafana port forward:
   `kubectl --context strata -n strata-monitoring port-forward --address 127.0.0.1 svc/grafana 13000:3000`. Open http://127.0.0.1:13000. Select the STRATA dashboard, Last 15 minutes, refresh every 5s.
4. In the first terminal:
   ```powershell
   New-Item -ItemType Directory -Force logs | Out-Null
   node scripts/k8s-gate.mjs --steps inventory,flow --state logs/demo-state.json
   node scripts/k8s-gate.mjs --steps storage-loss --state logs/demo-state.json
   node scripts/k8s-gate.mjs --steps scaling --state logs/demo-state.json
   node scripts/k8s-gate.mjs --steps monitoring
   ```
   The monitoring drill takes approximately five minutes. Observe the chaos rules while active. Do not run against another cluster.
5. Open the [successful GitHub Actions run](https://github.com/MohamedFawzy2004/strata/actions/runs/50010978075) and the [intentional failed-candidate rollback run](https://github.com/MohamedFawzy2004/strata/actions/runs/50012680190). If offline, use the recorded evidence above.
6. After showing the file, clean up its test data with `node scripts/k8s-gate.mjs --steps cleanup --state logs/demo-state.json`. If a run is interrupted, use `node scripts/k8s-gate.mjs --steps restore,inventory`. Never submit the generated state file or any real secrets.

## Additional technical deliverables (specification sections 2, 5, 7, 8)

- Five independent REST services with private data ownership, health/readiness, metrics, testing and API documentation.
- 13 diagrams: five ERDs, five service sequence diagrams, event-driven architecture, upload collaboration, Kubernetes deployment. [Diagram directory](strata/docs/diagrams/README.md).
- Five OpenAPI contracts, service tests and integration, contract and recovery tests.
- Container build, per-service Kubernetes configuration, four two-replica Deployments, three Storage StatefulSet pods and persistent volumes.
- Prometheus/Grafana, controlled latency and error injection, complete CI/CD, verified rollback.
- The recorded Kubernetes 50-check gate also verifies restart, PVC persistence, readiness blocking traffic, and scaling.
- Limit: this is a single-host Minikube lab. It demonstrates pod-level failure, not independent host/disk/availability-zone failure.

The supplied archive retains the original source and report unchanged. The added presentation and curated evidence are for the hand-in and defense. 
