# ADR 0013: Repair claim order favours the failure that is still open

- Status: accepted (M8)

## Context

Replication workers lease due tasks in batches of 4 per tick (1 s) per pod with `FOR UPDATE SKIP LOCKED`.
Tasks have one of three causes: `NODE_DOWN` (fan-out of a Registry event), `INTEGRITY` (a confirmed bad
copy) and `SWEEP` (the periodic safety net for missed events and returning capacity). Tasks used to be
claimed strictly by id.

The Kubernetes gate failed its storage-loss step twice, both times right after a whole-cluster restart:

1. At `e9ac490` every Storage node was briefly DOWN, the sweep queued about 4,000 tasks, and the storage-2
   repairs queued minutes later were still PENDING when the gate stopped waiting after 90 s.
2. At `7f3da3a` (sweep moved behind events) storage-1 had been DOWN for a few seconds at startup. Its
   event queued about 4,800 `NODE_DOWN` tasks; 2,592 ended as `ALREADY_SATISFIED` and 2,260 were still
   ahead of the storage-2 repairs when the gate timed out.
3. At `3eec4bf` (rule 2 below) the storage-2 repairs finished within 2 s, except two chunks that already
   had a waiting task from storage-1's earlier DOWN. Tasks are deduplicated per chunk, so the storage-2
   event was dropped and those tasks kept `failed_node = storage-1`, a node that was UP again.

Throughput was as designed (480 tasks a minute across two pods). The order was wrong.

## Decision

The claim orders by, in turn:

1. `(cause = 'SWEEP')`: event-driven tasks before the safety sweep (`7f3da3a`).
2. Whether the task's `failed_node` is DOWN right now, from the Registry's node list read once per tick:
   a node that is still down has chunks at one copy, while a node that came back mostly left satisfied tasks.
3. `id`: oldest first.

If the Registry cannot be read, the down list is empty and the order is rules 1 and 3 only.

A NodeDown for a different node re-targets the chunk's waiting task (`failed_node`, cause and event are
replaced), so rule 2 sees the failure that is open now. A RUNNING task, an INTEGRITY task (its
`failed_node` names the node with the bad copy, ADR 0008) and a repeat of the same failure are left alone.

## Consequences

- A real node loss is repaired at full speed even behind a large backlog from a restart.
- Tasks for a returned node and sweep tasks wait longer. They still run, so a copy the returned node really
  lost is still repaired.
- One extra Registry read per worker tick (two pods, once a second).
- Four unit tests: a 12-task sweep backlog, and a 12-task backlog for a returned node, each queued before
  four repairs for a node that is DOWN (one claim batch must take the four); a waiting task re-targeted by a
  newer NodeDown; an INTEGRITY task that is not re-targeted. Each failed before its change, or with the
  guard removed.
