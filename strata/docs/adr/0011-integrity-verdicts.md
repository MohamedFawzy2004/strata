# ADR 0011: Evidence-based integrity verdicts and leased scan pages

- Status: accepted (implemented in a35a556, 5e59842)
- Owner service: Replication (integrity scans); Storage provides node identity

## Context

An integrity scan reads every replica of every chunk and decides whether a copy is good. A wrong
verdict is dangerous in both directions:

- Calling a reachable but slow node "missing" would delete metadata for a good copy.
- Calling a node "healthy" because it answered *something* would hide corruption or a wrong node
  answering on a reused address.

Two Replication pods run scans at the same time and must not scan the same page twice.

## Decision

Each replica read gets exactly one verdict:

| Verdict | Requires |
| --- | --- |
| HEALTHY | 200 with matching length and SHA-256 **and** `x-node-id` equal to the probed node |
| MISSING | two reads, each `404 OBJECT_NOT_FOUND` with `details.node_id` equal to the probed node (header must match if present) |
| CORRUPT | two reads whose bytes do not match the recorded SHA-256 |
| UNREACHABLE | no response, reset, timeout, aborted body, or node not UP in Registry |
| UNKNOWN | 5xx (including chaos), a 404 from another node, missing or mismatched identity |

Rules:

- A replica is removed from metadata only if it is **confirmed** bad (MISSING or CORRUPT) **and**
  another replica of the same chunk was verified HEALTHY in the same scan. A repair task then
  restores the replication factor from the verified copy.
- A chunk is `lost` only if every replica is confirmed bad.
- UNREACHABLE and UNKNOWN never change metadata. They count as `inconclusive` on the scan.
- Storage sets `x-node-id` on every response, errors included.

Scans are paged and leased: `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED)`, with a
claim token, a 120 s lease and a 60 s time budget per page. Progress (cursor and tallies) commits
only if the token still matches, so a pod that lost its lease cannot overwrite another pod's progress.

## Consequences

- A timeout never proves a replica missing, and a transient error never proves it healthy.
- Scan results distinguish confirmed problems from "could not tell", which operators need during
  chaos or partial outages.
- A crashed pod's page is picked up after its lease expires and continues from the saved cursor.

## Evidence

Replication unit tests (real PostgreSQL, fake Storage/Metadata) cover: unreachable node, 5xx is
UNKNOWN, foreign 404, wrong identity, anonymous answers, corruption confirmed by two reads,
confirmed-missing removed and repaired, and two workers on one page. The identity tests were added
after an automated security review flagged that an answer without identity was accepted; they
failed before the fix.
