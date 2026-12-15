# Diagrams

There are 13 diagrams: one ERD and one main sequence per service, plus three system views. Each one has
three files:

- the Mermaid source in `src/`, which is the only file to edit;
- an SVG export in `svg/`;
- a PNG export at 2x scale in `png/`.

The exports are rendered locally, without any online diagram service. Every diagram was checked against
the code at the commit that added it: the migrations, the route handlers and the rendered Kubernetes
objects.

| ID | Diagram | Source | What it shows |
| --- | --- | --- | --- |
| D01 | Auth ERD | [src](src/D01-auth-erd.mmd) · [svg](svg/D01-auth-erd.svg) · [png](png/D01-auth-erd.png) | Users with one-to-many refresh tokens. Email and token hash are unique. Expiry, revocation and token families. Login throttle table. |
| D02 | Metadata ERD | [src](src/D02-metadata-erd.mmd) · [svg](svg/D02-metadata-erd.svg) · [png](png/D02-metadata-erd.png) | Files → chunks → verified locations. Composite unique keys. `DELETED` tombstone. Cleanup queue with claim leases. |
| D03 | Storage ERD | [src](src/D03-storage-erd.mmd) · [svg](svg/D03-storage-erd.svg) · [png](png/D03-storage-erd.png) | Per-pod SQLite catalog: `objects` (path owned by the pod's volume) and `chaos_rules` (with expiry). The two tables have no relationship, and none is drawn. |
| D04 | Registry ERD | [src](src/D04-registry-erd.mmd) · [svg](svg/D04-registry-erd.svg) · [png](png/D04-registry-erd.png) | Nodes with a `last_seen` index, plus epoch, boot and sequence fencing. Outbox unique on `event_id` and on `(node_id, failure_epoch)`. Delivery lifecycle. |
| D05 | Replication ERD | [src](src/D05-replication-erd.mmd) · [svg](svg/D05-replication-erd.svg) · [png](png/D05-replication-erd.png) | Policy singleton. Tasks with leases, attempts and one active task per chunk. NodeDown inbox with cursor and deduplication. Integrity scans. |
| D06 | Auth sequence | [src](src/D06-auth-sequence.mmd) · [svg](svg/D06-auth-sequence.svg) · [png](png/D06-auth-sequence.png) | Register, login with throttling, verification called by Metadata, refresh rotation. Error path: a reused refresh token revokes its whole family. |
| D07 | Metadata sequence | [src](src/D07-metadata-sequence.mmd) · [svg](svg/D07-metadata-sequence.svg) · [png](png/D07-metadata-sequence.png) | Authenticate, split, plan, write to 2 nodes, commit `AVAILABLE`. Ordered read with replica fallback. Error paths: transfer admission (503 BUSY), incomplete replication, and no readable replica. |
| D08 | Storage sequence | [src](src/D08-storage-sequence.mmd) · [svg](svg/D08-storage-sequence.svg) · [png](png/D08-storage-sequence.png) | Reconcile on startup, register, heartbeats with fencing, atomic PUT (tmp, fsync, verify, rename, catalog). Recovery after a crash between rename and insert. |
| D09 | Registry sequence | [src](src/D09-registry-sequence.mmd) · [svg](svg/D09-registry-sequence.svg) · [png](png/D09-registry-sequence.png) | Last valid heartbeat, 15 s threshold, exactly one DOWN transition across 2 pods. Outbox delivery with backoff and acknowledgement. |
| D10 | Replication sequence | [src](src/D10-replication-sequence.mmd) · [svg](svg/D10-replication-sequence.svg) · [png](png/D10-replication-sequence.png) | NodeDown receipt, reverse lookup (extension X01), lease claim, verified source, copy and read-back, conditional update. Conflict branches. |
| D11 | System architecture | [src](src/D11-system-architecture.mmd) · [svg](svg/D11-system-architecture.svg) · [png](png/D11-system-architecture.png) | The five owners and their private databases, REST arrows, the asynchronous NodeDown POST, and monitoring. GFS and HDFS references [R1, R2] are drawn on the diagram as links. |
| D12 | Upload collaboration | [src](src/D12-upload-collaboration.mmd) · [svg](svg/D12-upload-collaboration.svg) · [png](png/D12-upload-collaboration.png) | Communication notation (object links with numbered messages) for one upload: both writes, both receipts and the final metadata commit. |
| D13 | Kubernetes deployment | [src](src/D13-kubernetes-deployment.mmd) · [svg](svg/D13-kubernetes-deployment.svg) · [png](png/D13-kubernetes-deployment.png) | Namespaces, 4 × 2 Deployments, 3 storage ordinals with PVCs, headless and ClusterIP Services, 4 private databases, ConfigMaps, Secrets kept out of Git, Prometheus and Grafana. |

## Legend

| Notation | Meaning |
| --- | --- |
| Solid arrow | Synchronous REST/JSON call |
| Dashed arrow | Asynchronous REST notification (NodeDown), or telemetry (Prometheus scrape) |
| Cylinder joined by a plain line | Private persistence owned by one service |
| Dotted ERD line | Logical reference with no foreign key |

The sequence diagrams draw replies as dashed arrows, which is the usual UML notation. An open arrowhead in
a sequence diagram marks the asynchronous NodeDown POST.

## References (on D11)

- **[R1]** S. Ghemawat, H. Gobioff and S.-T. Leung, "The Google File System", SOSP 2003.
  <https://research.google/pubs/the-google-file-system/>
  - Borrowed: metadata is kept apart from chunk storage; files are stored as fixed-size chunks with
    replicas.
- **[R2]** Apache Hadoop, "HDFS Architecture".
  <https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html>
  - Borrowed: heartbeats identify unavailable data nodes, and under-replicated blocks are re-replicated.

Strata does not implement either protocol. File bytes pass through Metadata, the system is five REST
services, and there are no GFS chunk leases.

## Re-rendering

```powershell
cd docs/diagrams/render; npm ci; npm run render
```

The renderer is pinned in `render/package.json` and `render/package-lock.json`: Mermaid 12.4.1 and
playwright-core 1.66.0. It is kept out of the service workspaces so that the main `npm ci` stays small.

It runs in a local Chromium. By default it uses one already installed by Playwright; set
`STRATA_CHROMIUM` to use another Chrome or Chromium executable. Pass IDs to render only some diagrams:
`npm run render -- D07 D11`.
