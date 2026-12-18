-- Login throttle state, shared by every Auth pod. Keys are SHA-256 of the normalised email,
-- so unknown addresses are never stored in plain text. Rows are purged once their window ends.
CREATE TABLE login_attempts (
  key_hash     text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  failures     integer NOT NULL CHECK (failures >= 0),
  window_start timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_attempts_window_idx ON login_attempts (window_start);
