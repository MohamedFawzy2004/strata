# ADR 0005: Login throttle stored in the Auth database

- Status: accepted (M1, after three security-review findings)

## Context

The first throttle was an in-memory map. Evicting entries let a spray of other emails reset a victim's
counter. Refusing new keys instead would have locked out every user. With two Auth pods, each pod also
counted separately.

## Decision

Failures are counted in `login_attempts`, keyed by the SHA-256 of the normalized email, with one atomic
upsert per attempt. After `LOGIN_MAX_FAILURES` (5) in `LOGIN_WINDOW_SECONDS` (900), further attempts get
429, even with the correct password, until the window ends.

## Consequences

- The limit is shared by both Auth pods and survives restarts. No raw email is stored in the table.
- It is per email, not per client. Spraying many emails is bounded only by the hashing limit (open finding 5
  in `SECURITY.md`).
