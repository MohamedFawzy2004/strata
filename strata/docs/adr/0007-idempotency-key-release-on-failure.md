# ADR 0007: A FAILED upload releases its Idempotency-Key

- Status: accepted (M1)

## Decision

Uploads accept an `Idempotency-Key` together with `X-Content-SHA256`. The key is unique per owner (a partial
unique index). A replay with the same key and digest returns the original file (200). The same key with
different content is rejected with 422. When an upload fails, the file row becomes FAILED and its key is set
to NULL in the same statement.

## Consequences

A client that retries a failed upload with the same key starts a fresh attempt instead of replaying the
failure. A test proves this, and a mutation check showed the test fails without the release.
