-- Storage node local catalog (SQLite, one per pod, on the pod's own volume).
CREATE TABLE objects (
  chunk_id   TEXT    PRIMARY KEY CHECK (chunk_id GLOB '[1-9]*' AND length(chunk_id) <= 16),
  path       TEXT    NOT NULL UNIQUE,
  size       INTEGER NOT NULL CHECK (size >= 0),
  hash       TEXT    NOT NULL CHECK (length(hash) = 64),
  created_at TEXT    NOT NULL
);
CREATE TABLE chaos_rules (
  id         INTEGER PRIMARY KEY,
  type       TEXT    NOT NULL UNIQUE CHECK (type IN ('latency', 'error_rate')),
  value      REAL    NOT NULL CHECK (value >= 0),
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  expires_at TEXT
);
