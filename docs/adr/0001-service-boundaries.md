# ADR 0001: Five services, REST only, one private database each

- Status: accepted (M1)

## Context

The brief asks for a distributed file store split into Auth, Metadata, Storage, Registry and Replication,
deployed with 2/2/3/2/2 application pods.

## Decision

- Each service is its own npm workspace under `services/`, with its own migrations, tests, Dockerfile and
  OpenAPI document. Shared code is limited to `packages/kit` (HTTP envelope, guards, metrics, config parsing).
  No service imports another service's code or reads another service's tables.
- Services talk only over REST (JSON, or `application/octet-stream` for chunk bytes). There is no message
  broker. The Registry's NodeDown notification is an HTTP call (ADR 0004).
- Auth, Metadata, Registry and Replication each own one PostgreSQL database, reachable only with that
  service's credentials. Each Storage node owns a SQLite catalog and a data directory on its own volume.
- Kubernetes: Deployments `auth`, `metadata`, `registry`, `replication` with 2 replicas; StatefulSet
  `storage` with 3 (stable names `storage-0..2` and one PVC each); one single-replica PostgreSQL StatefulSet
  per database.

## Consequences

- `scripts/lint.mjs` enforces the boundaries: imports stay inside a service or go through `@strata/kit`,
  and each service's SQL touches only its own tables.
- Cross-service consistency is handled explicitly with idempotent calls, leases and fencing
  (ADRs 0004, 0010), not with distributed transactions.
