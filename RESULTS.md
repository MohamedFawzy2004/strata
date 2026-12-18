# Verified results

The recorded runs below were completed before packaging. The student's personal demonstration and instructor access remain separate steps.

| Check | Result | Revision |
| --- | --- | --- |
| Local unit suite, including shared kit | 92/92 | cf5d765 |
| GitHub service-unit matrix | 91/91 (17 Auth, 20 Metadata, 11 Storage, 12 Registry, 31 Replication) | f440bb4 |
| Integration / contract / recovery | 14/14, 16/16, 4/4 | f440bb4 |
| Project lint / workflow policy / manifests | 7/7, 35/35, 38/38 | f440bb4 |
| Full Kubernetes recovery gate | 50/50 | 122617d |
| Monitoring + chaos drill | 10/10 | cf5d765 |
| Release pipeline | All eight stages green | 122617d |
| Remote rollback | Candidate failed; release digests restored; seeded file byte-exact; smoke passed; no tag | 122617d |

## Cluster recovery (17 December)

File length: 5,242,897 bytes (5 MiB + 17 bytes), six chunks, two replicas per chunk. Placement pairs: 12 02 01 12 02 01. Storage-2 was marked DOWN 15.594 seconds after its last heartbeat (18.5 seconds after scale-down). Four affected chunks repaired 18.9 seconds after scale-down. Download while the third node was absent for 61 seconds matched SHA-256. Seven PVCs retained. Authenticated reads during Metadata scaling: 431 successful, zero failed.

## Monitoring (17 December)

![Recorded Grafana dashboard](Grafana.jpg)

The drill at cf5d765 included latency and error injection followed by node loss. Under-replicated chunks peaked at 390 and returned to zero. Prometheus estimates approximately 399 repairs during this measured window. The screenshot shows a historical lab measurement.

## GitHub proof

- [v1.0.0 release](https://github.com/MohamedFawzy2004/strata/releases/tag/v1.0.0)
- [Eight-stage release run](https://github.com/MohamedFawzy2004/strata/actions/runs/50010978075)
- [Rollback run](https://github.com/MohamedFawzy2004/strata/actions/runs/50012680190) (intentional failure, previous release recovered)
- [Latest push checks](https://github.com/MohamedFawzy2004/strata/actions/runs/50014815633)
- [Detailed evidence, image digests and limitations](strata/docs/evidence/README.md)

Single-node Minikube tests demonstrate pod-level failures. They do not establish independent machine, disk or zone availability. The local shared-kit test is recorded separately from the five-service CI matrix. No portfolio or optional UI is included.
