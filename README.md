# Strata · Distributed file storage

**CSE272 · Parallel & Distributed Systems**  
**Mohamed Ahmed Fawzy Abdelsaid** · Student ID **22100881**  
Individual project · 18 December 2026

[Project report (PDF)](CSE272-Strata.pdf) · [Source and setup](strata/README.md) · [Live demonstration](DEMO.md) · [Release v1.0.0](https://github.com/MohamedFawzy2004/strata/releases/tag/v1.0.0)

Strata splits a file into chunks and writes each one to two of three storage nodes. In the Kubernetes recovery test at the release revision,
the system repaired all four affected chunks after one node stopped. A download with the node still
offline matched the original file's SHA-256 digest.

## System design

| Diagram | What it shows |
| --- | --- |
| [D11 · Event-driven architecture](strata/docs/diagrams/png/D11-system-architecture.png) | REST boundaries, the asynchronous NodeDown notification, private databases and references to GFS and HDFS |
| [D12 · Upload collaboration](strata/docs/diagrams/png/D12-upload-collaboration.png) | Authentication, placement, two storage confirmations and the final metadata commit |
| [D13 · Kubernetes deployment](strata/docs/diagrams/png/D13-kubernetes-deployment.png) | Deployments, StatefulSets, volumes, service discovery and monitoring |

## Five services and ten service diagrams

| Service | Data ownership | ERD | Sequence | Schema | OpenAPI | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| [Auth](strata/services/auth/) | User accounts, login attempts and refresh token families | [D01](strata/docs/diagrams/png/D01-auth-erd.png) | [D06](strata/docs/diagrams/png/D06-auth-sequence.png) | [SQL](strata/services/auth/migrations/) | [API](strata/contracts/openapi/auth.json) | [Tests](strata/services/auth/test/) |
| [Metadata](strata/services/metadata/) | File state, ordered chunks, replica locations and deletion | [D02](strata/docs/diagrams/png/D02-metadata-erd.png) | [D07](strata/docs/diagrams/png/D07-metadata-sequence.png) | [SQL](strata/services/metadata/migrations/) | [API](strata/contracts/openapi/metadata.json) | [Tests](strata/services/metadata/test/) |
| [Storage](strata/services/storage/) | A separate SQLite catalog, volume and fault rules on each node | [D03](strata/docs/diagrams/png/D03-storage-erd.png) | [D08](strata/docs/diagrams/png/D08-storage-sequence.png) | [SQL](strata/services/storage/migrations/) | [API](strata/contracts/openapi/storage.json) | [Tests](strata/services/storage/test/) |
| [Node Registry](strata/services/registry/) | Membership, heartbeats and the failure event outbox | [D04](strata/docs/diagrams/png/D04-registry-erd.png) | [D09](strata/docs/diagrams/png/D09-registry-sequence.png) | [SQL](strata/services/registry/migrations/) | [API](strata/contracts/openapi/registry.json) | [Tests](strata/services/registry/test/) |
| [Replication](strata/services/replication/) | Placement policy, repair leases, retries and integrity scans | [D05](strata/docs/diagrams/png/D05-replication-erd.png) | [D10](strata/docs/diagrams/png/D10-replication-sequence.png) | [SQL](strata/services/replication/migrations/) | [API](strata/contracts/openapi/replication.json) | [Tests](strata/services/replication/test/) |

[All 13 diagrams with Mermaid sources, SVG and PNG exports](strata/docs/diagrams/README.md) · [API examples](strata/docs/api/examples.md) · [Design decisions](strata/docs/adr/README.md)

## Implementation and verification

| Requirement | Source and evidence |
| --- | --- |
| Independent services over REST | [40 operations](strata/contracts/operations.json) including 39 required operations and one internal reverse lookup. [Contract tests](strata/tests/contract/) check success and failure paths. |
| Containers and configuration | [Dockerfile](strata/deploy/docker/Dockerfile) builds five service images. [Kubernetes](strata/deploy/k8s/) contains a deployment, service, ConfigMap and safe Secret template for each service. |
| Automatic restart, readiness and scaling | [Cluster checks](strata/scripts/k8s-gate.mjs) and [demonstration commands](DEMO.md). During scaling from 2 to 4 to 2 Metadata pods, all 431 authenticated reads succeeded. |
| Replication and recovery | [Upload and download tests](strata/tests/integration/) · [Node loss tests](strata/tests/recovery/) · [Measured results](CSE272-Strata.pdf) |
| Observability and fault injection | [Prometheus and Grafana](strata/deploy/monitoring/) · [Recorded dashboard during the drill](Grafana.jpg) |
| Delivery and rollback | [Workflow](strata/.github/workflows/pipeline.yml) · [Successful release](https://github.com/MohamedFawzy2004/strata/actions/runs/50010978075) · [Deliberately failed candidate and verified rollback](https://github.com/MohamedFawzy2004/strata/actions/runs/50012680190) · [Digests and test history](strata/docs/evidence/README.md) |

## Reproduce the submission

Clone this branch for Git-based checks, then follow [DEMO.md](DEMO.md). All application commands run inside `strata/`.

```sh
git clone --single-branch --branch cse272-submission https://github.com/MohamedFawzy2004/strata.git CSE272
cd CSE272/strata
```

The release ran on [`122617d`](https://github.com/MohamedFawzy2004/strata/commit/122617d). The code in this hand-in matches
[`f440bb4`](https://github.com/MohamedFawzy2004/strata/commit/f440bb4), which added documentation after the release.
The application README in this copy points to the completed runs. GitHub Actions runs from the
[original workflow on main](https://github.com/MohamedFawzy2004/strata/blob/f440bb4/.github/workflows/pipeline.yml).
The repository and run pages require GitHub access. The source, diagrams, report and demonstration
instructions are also available in the [branch ZIP](https://github.com/MohamedFawzy2004/strata/archive/refs/heads/cse272-submission.zip).
