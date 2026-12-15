# ADR 0004: Heartbeats, epoch fencing, and NodeDown as an HTTP event through an outbox

- Status: accepted (M3)

## Decision

- Each Storage node registers with a fresh `boot_id` and heartbeats every `HEARTBEAT_SECONDS` (5).
  Re-registration increments the node's epoch. A heartbeat with an older epoch or a repeated sequence
  number is rejected, so a previous incarnation cannot keep a node alive.
- A Registry sweep (every second, on both pods) marks a node DOWN when its last heartbeat is older than
  `NODE_DOWN_SECONDS` (15, at least twice the heartbeat). The transition is a conditional UPDATE, so
  concurrent sweeps produce one transition.
- In the same transaction the Registry writes a NodeDown event to `node_events_outbox`. The table is unique
  on `event_id` and on `(node_id, failure_epoch)`. A delivery loop leases pending rows (10 s), POSTs them to
  Replication's `/replication/node-down`, and retries with backoff until it gets a success.
- Replication inserts the event into `node_down_inbox` keyed by `event_id`. A redelivery is a no-op, and
  the scan (ADR 0003) enqueues at most one active repair per chunk.

## Consequences

- Delivery is at least once, and processing is idempotent. A Registry or Replication restart in the middle
  of delivery loses nothing.
- DOWN is recorded 15-16 s after the last heartbeat (threshold plus at most one sweep), so up to about 21 s
  after the node actually stopped. Measured: 15.0 s and 15.2 s locally, 15.6 s in Minikube, with repairs
  committed 1-3 s after detection locally.
