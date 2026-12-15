# ADR 0008: Repair avoids the node whose copy was lost

- Status: accepted (M1)

## Decision

When a repair picks a target, it first chooses an UP node that holds no copy and is not the task's
`failed_node`. It falls back to the failed node only if no other node qualifies.

## Consequences

A returning node may still list the lost copy in its catalog until cleanup (ADR 0010) removes it. Avoiding
that node prevents a repair from "succeeding" against a stale entry. A unit test covers the preference, and
reverting it failed that test (mutation check).
