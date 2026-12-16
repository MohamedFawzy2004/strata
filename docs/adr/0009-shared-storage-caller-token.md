# ADR 0009: One caller credential for all Storage nodes (accepted limitation)

- Status: accepted (M1); amended in M8, when the Registry started binding each node ID to its own address.

## Context

Internal routes authenticate the caller service with `X-Strata-Caller` plus a per-service token. All three
Storage pods come from one StatefulSet template, so they receive the same Secret.

## Decision

Storage nodes share `TOKEN_STORAGE`. The Registry binds each node's `base_url` to the allowlisted
ordinal address, and it fences re-registration by epoch (ADR 0004).

## Consequences

On its own, the shared token let a compromised Storage pod register or heartbeat under another node's ID.
That could fence the real node, or keep a dead node looking UP (finding 3 in `SECURITY.md`).

A token per ordinal does not close this while all three pods mount the same Secret: a compromised pod would
hold every token. So the M8 amendment binds the node ID to the network instead. On every register and
heartbeat, the Registry resolves the node's derived host (`storage-N.storage.strata.svc.cluster.local` in
Kubernetes, `127.0.0.1` locally) and requires the request's source address to be one of the results.
The headless Service publishes each pod under its own name (`publishNotReadyAddresses: true`, so a pod that
is still starting can register). Pod-to-pod traffic keeps its source IP; this was checked on the lab, where
Registry's connections come from the Storage pod IPs. An unresolvable name answers 503
`IDENTITY_UNRESOLVED` and the node retries. A foreign address answers 403 `IDENTITY_MISMATCH`.

What remains: a pod that can take over another pod's IP. On this lab that needs cluster or node access,
not a compromised container (containers drop all capabilities). A stronger identity, such as
service-account tokens checked with a TokenReview, would also cover that case.
