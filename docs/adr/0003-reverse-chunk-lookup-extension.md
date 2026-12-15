# ADR 0003: Extension X01, a reverse chunk lookup for repair

- Status: accepted (M3). **Extension**: this is not one of the 39 required operations. It is labelled X01
  in `contracts/operations.json`.

## Context

The required per-chunk routes answer "where is chunk N?". When a node fails, Replication needs the opposite:
every chunk that had a replica on that node. Without an index, it would have to walk every file.

## Decision

Metadata exposes `GET /internal/chunks`. The route is internal, and only the Replication caller identity may
call it. It returns chunks of AVAILABLE files, optionally filtered by `node_id` or `file_id`, with keyset
pagination (`after_id`, `limit` up to 500). On its first page it also returns a high-water mark
(`through_id`), so a scan that started before new uploads stops at a fixed point.

## Consequences

- A NodeDown scan is paged and resumable. Replication stores its cursor and high-water mark in its inbox
  row, so a pod restart resumes the scan instead of starting over.
- The same route also defines the scope of integrity scans (ADR 0011).
- It is tested like the required routes (`tests/contract/routes.test.ts`) but always reported separately.
