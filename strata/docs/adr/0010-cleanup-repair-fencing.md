# ADR 0010: Fencing physical cleanup against concurrent repair

- Status: accepted (implemented in 8fe17af, de7708d)
- Owner service: Metadata (cleanup queue); Replication is a client

## Context

When a chunk's replica set changes (a repair moves a copy off a failed node, or a file is deleted),
Metadata enqueues a physical DELETE of the copy that is no longer referenced. Repairs run in
Replication and commit the new replica set back to Metadata with `PUT /chunks/:id/replicas`.

Two races could lose data:

1. A cleanup DELETE of the copy on node N is in flight while a repair commits a replica set that
   re-adds N. Metadata would then point at a copy that is being deleted.
2. The DELETE times out or the connection resets. Its outcome is unknown: the copy may or may not
   still exist. If the job were released, a repair could re-add N in the meantime.

There are no database transactions across REST calls. Each service owns its database, so we cannot
hold a Metadata row lock while Storage deletes a file.

## Decision

Cleanup is a claim with a lease, fenced by the chunk row lock and the chunk version:

1. **Claim** (short transaction): lock the chunk row (`FOR UPDATE`) and the job (`FOR UPDATE SKIP
   LOCKED`). If the copy is referenced again, mark the job DONE without deleting. Otherwise mark it
   `CLAIMED` with a fresh `claim_token` and `claim_until = now() + 60 s`.
2. **Delete** (no transaction): `DELETE /objects/:id` on the Storage node, 3 s timeout, well inside
   the 60 s lease.
3. **Finish** (short transaction, chunk row locked): on success, mark DONE only if the token still
   matches. On any sent-but-failed call, keep the claim and record the error. In both cases, bump
   `chunks.version`, so a repair that read the chunk before the delete fails its optimistic version
   check (`STALE_VERSION`).
4. If the node is not UP, nothing was sent: release to PENDING with backoff `min(300, 2^attempts)` s.

While a job for node N is `CLAIMED`, `PUT /chunks/:id/replicas` that adds N returns
`409 CLEANUP_IN_PROGRESS` (after the `STALE_VERSION` check). Replication treats it as retryable
(`RETRY_WAIT`, then `FAILED` after max attempts). Enqueueing never demotes a CLAIMED job.

## Consequences

- A copy that is referenced is never deleted. A delete with an unknown outcome keeps fencing until
  its lease expires and a later attempt confirms the delete.
- Two independent fences protect repairs: the cleanup claim and Metadata's version CAS.
- `409 CLEANUP_IN_PROGRESS` is an additive error code. No existing response changed.
- **Residual risk:** a "zombie" deleter that is still sending after its lease expired. This is
  mitigated, not eliminated, because the 3 s HTTP timeout is far shorter than the 60 s lease.

## Evidence

Metadata unit tests, all with real PostgreSQL and fake Storage nodes:

- "race: a delete in flight fences a commit that re-adds that node (409 CLEANUP_IN_PROGRESS)"
- "race: a delete that finishes between the repair write and its commit makes the commit stale"
- "race: a delete with an unknown outcome (connection reset) keeps fencing and makes older reads stale"
- "race: a commit that wins first makes the queued cleanup a no-op"

The unknown-outcome test was written first and failed (job released to PENDING) before the fix.
