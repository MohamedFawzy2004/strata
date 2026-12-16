# Architecture decision records

| ADR | Decision |
| --- | --- |
| [0001](0001-service-boundaries.md) | Five services, REST only, one private database each |
| [0002](0002-chunking-and-replication.md) | 1 MiB chunks, replication factor 2, commit only after verified replicas |
| [0003](0003-reverse-chunk-lookup-extension.md) | Extension X01: reverse chunk lookup for repair |
| [0004](0004-failure-detection-and-nodedown-event.md) | Heartbeats, epoch fencing, NodeDown as an HTTP event through an outbox |
| [0005](0005-login-throttle-in-auth-database.md) | Login throttle stored in the Auth database |
| [0006](0006-readiness-gate-until-migrations.md) | 503 NOT_READY until migrations are applied |
| [0007](0007-idempotency-key-release-on-failure.md) | A FAILED upload releases its Idempotency-Key |
| [0008](0008-repair-target-preference.md) | Repair avoids the node whose copy was lost |
| [0009](0009-shared-storage-caller-token.md) | One caller credential for all Storage nodes (accepted limitation) |
| [0010](0010-cleanup-repair-fencing.md) | Fencing physical cleanup against concurrent repair |
| [0011](0011-integrity-verdicts.md) | Evidence-based integrity verdicts and leased scan pages |
| [0012](0012-release-bundles-and-rollback.md) | Release bundles by digest, staging and rollback in one job |
| [0013](0013-repair-claim-order.md) | Repair claim order favours the failure that is still open |
| [0014](0014-drain-closes-keep-alive.md) | Draining pods close keep-alive connections |
