# ADR 0006: Business routes answer 503 NOT_READY until migrations are applied

- Status: accepted (M1)

## Context

In the first five-process run, Storage registered before the Registry had created its tables, and got a 500.

## Decision

`createService` accepts `acceptingTraffic()`. Until it returns true, every non-operational route answers
503 `NOT_READY` with `Retry-After: 1`. `/health` stays 200, and `/ready` reports the reason. Each service
reports true only after its migrations have been applied.

## Consequences

- Callers retry instead of failing during startup. Kubernetes keeps the pod out of the Service until it is ready.
- The process listens early, so liveness and readiness can be observed during startup.
