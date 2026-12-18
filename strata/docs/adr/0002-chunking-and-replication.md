# ADR 0002: 1 MiB chunks, replication factor 2, commit only after verified replicas

- Status: accepted (M2)

## Decision

- Metadata splits each upload into chunks of `CHUNK_BYTES` (default and maximum 1 MiB). Storage rejects a
  larger body.
- Replication decides placement. `POST /replication/plan` (Metadata caller only) returns `REPLICATION_FACTOR`
  (default 2) distinct UP nodes, or 503 `INSUFFICIENT_NODES`. The UP nodes are sorted by ordinal and the
  list starts at `chunk_id mod N`. Chunk ids are sequential, so one file's chunks rotate across the nodes
  and consecutive files start on different nodes.
- M8 change: placement first rotated by `chunk_no`. That put every file's first chunk on storage-0 and
  storage-1. On the lab, a workload of single-chunk files left storage-2 with 27 of about 2,930 replicas.
  Rotating by `chunk_id` spreads them evenly (unit test: 30 single-chunk files give 20 replicas per node).
  Rotation balances replica counts, not bytes; a capacity-aware choice would use the nodes' `used_bytes`.
- Metadata streams each chunk to every target with its SHA-256 and records a location only after the node
  confirms the digest. A file becomes AVAILABLE only when every chunk has the required number of verified
  replicas. Otherwise the upload fails with 503 `REPLICATION_INCOMPLETE` and the file is marked FAILED.
- Downloads read each chunk from its replicas, UP nodes first, and verify length and SHA-256 before sending it.
  A bad copy falls through to the next replica and triggers a bounded integrity check (ADR 0011). If no copy
  verifies, the download fails with 503 `NO_READABLE_REPLICA`.

## Consequences

- Losing one Storage node never loses data. Repair (ADR 0004, ADR 0008) restores the factor.
- An upload needs at least two UP Storage nodes.
- Memory per transfer stays at about two chunks. This is the basis of the transfer limits in `SECURITY.md`.
