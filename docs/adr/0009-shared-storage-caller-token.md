# ADR 0009: One caller credential for all Storage nodes (accepted limitation)

- Status: accepted as a known limitation (M1). Revisit before any shared deployment.

## Context

Internal routes authenticate the caller service with `X-Strata-Caller` plus a per-service token. All three
Storage pods come from one StatefulSet template, so they receive the same Secret.

## Decision

Storage nodes share `TOKEN_STORAGE`. The Registry binds each node's `base_url` to the allowlisted
ordinal address, and it fences re-registration by epoch (ADR 0004).

## Consequences

A compromised Storage pod could register or heartbeat under another node's ID. That could fence the real
node, or keep a dead node looking UP. This is open finding 3 in `SECURITY.md`. The remedy is a token per
ordinal (one Secret key per pod, selected by the pod name) that the Registry checks against `node_id`.
