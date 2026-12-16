# ADR 0014: Draining pods close keep-alive connections

- Status: accepted (M8, `7f3da3a`)

## Context

On SIGTERM a pod keeps serving for `DRAIN_MS` (5 s) with `/ready` at 503, so the Service stops routing new
connections to it, and then calls `app.close()`. Clients that already hold a pooled keep-alive socket to the
pod keep using it during the drain. When `app.close()` closes idle sockets, a request sent on one at that
moment fails with ECONNRESET. The Kubernetes gate at `e9ac490` saw this once in 240 requests while a
Metadata pod shut down. The interrupted run at the same commit saw none, so it is intermittent.

## Decision

While draining, every response carries `Connection: close`. The SIGTERM handler calls
`Service.beginDrain()`, which also lets a test enter the draining state without signals (Windows cannot
deliver SIGTERM to a child process).

## Consequences

- Keep-alive clients drop their socket to the draining pod after their next response and reconnect through
  the Service to a pod that is still ready.
- A client that sends nothing during the whole 5 s drain still holds an idle socket at close, so the race is
  narrowed, not removed. Only a client that sends its first request in the same instant the socket closes
  can still see a reset; the gate's steady probe is not that case.
- A kit test over a real keep-alive socket checks the header, the server closing the socket and `/ready`
  answering 503. It failed before the change.
