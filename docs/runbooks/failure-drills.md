# Failure drills

Run these only against the local profile or the Minikube lab. Each drill restores what it breaks.

## Lose a Storage node (local)

```sh
node scripts/dev-up.mjs
node --test --test-concurrency=1 "tests/recovery/**/*.test.ts"
```

The test stops the `storage-2` process (its PID from `logs/dev-pids.json`) and checks, in order:

1. The Registry marks it DOWN 15 s after its last heartbeat (`NODE_DOWN_SECONDS`).
2. The NodeDown event reaches Replication, and every chunk that had a copy there is repaired onto the
   remaining nodes. Repairs are measured at 1-3 s after detection.
3. The fixture file downloads byte-exact throughout.
4. When `storage-2` returns, it registers with a higher epoch and its stale copies are cleaned up.

What to watch: `strata_under_replicated_chunks` goes up, then back to 0, and Replication tasks reach
`SUCCEEDED` (`GET /replication/tasks` with the operator token).

## Lose a Storage pod (Minikube)

```sh
node scripts/k8s-gate.mjs --steps flow,storage-loss
```

Same checks, run inside the cluster (`flow` uploads the test file the drill follows). The StatefulSet
recreates the pod with its PVC, and one DOWN transition is recorded even though two Registry pods are
sweeping. When the run ends, passed or failed, the gate scales every workload back to its normal count and
disables chaos rules; after a Ctrl+C, run `node scripts/k8s-gate.mjs --steps restore,inventory`.

## Break one service's database (local)

```sh
node scripts/gate-ops.mjs --break replication     # or auth, metadata, registry
```

Only the named service turns unready (`/ready` 503 with the database as the cause). `/health` stays 200, and
the other services stay ready. Readiness recovers after the container is restarted. The script stops and
starts only that one compose container.

## Inject latency or errors on a Storage node

The chaos routes need the operator token (`X-Strata-Operator-Token`), and every rule expires:

| Route | Body | Effect |
| --- | --- | --- |
| `POST /chaos/latency` | `{"ms": 1-10000, "ttl_s": ...}` | delays the node's object routes |
| `POST /chaos/error-rate` | `{"probability": 0-1, "ttl_s": ...}` | answers 503 `CHAOS_INJECTED` with that probability |
| `DELETE /chaos` | none | clears all rules on that node |

Expected: uploads that hit a failing node fail with 503 `REPLICATION_INCOMPLETE` (no partial file
becomes AVAILABLE). Downloads fall through to the other replica. The Grafana error-rate panels show the
spike, and `StrataHighErrorRatio` fires if more than 5% of requests answer 5xx for 2 minutes.

## Check integrity

`POST /integrity/check` (Replication, operator token) with `{"file_id": N}` re-reads every replica of the
file and verifies its digest. A confirmed bad copy is repaired (ADR 0011).
