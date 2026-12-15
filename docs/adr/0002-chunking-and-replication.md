# ADR 0002: 1 MiB chunks, replication factor 2, commit only after verified replicas

- Status: accepted (M2)

## Decision

- Metadata splits each upload into chunks of `CHUNK_BYTES` (default and maximum 1 MiB). Storage rejects a
  larger body.
- Replication decides placement. `POST /replication/plan` (Metadata caller only) returns `REPLICATION_FACTOR`
  (default 2) distinct UP nodes, rotating the starting node, or 503 `INSUFFICIENT_NODES`.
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
