-- Node Registry private schema: storage membership and the NodeDown transactional outbox.
CREATE TABLE nodes (
  id            text        PRIMARY KEY CHECK (id ~ '^storage-[0-9]{1,2}$'),
  name          text        NOT NULL,
  base_url      text        NOT NULL,
  last_seen     timestamptz NOT NULL DEFAULT now(),
  status        text        NOT NULL CHECK (status IN ('UP', 'DOWN')),
  used_bytes    bigint      NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  boot_id       uuid        NOT NULL,
  epoch         bigint      NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  seq           bigint      NOT NULL DEFAULT 0 CHECK (seq >= 0),
  failure_epoch bigint      NOT NULL DEFAULT 0 CHECK (failure_epoch >= 0),
  registered_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT nodes_name_key UNIQUE (name),
  CONSTRAINT nodes_base_url_key UNIQUE (base_url)
);
CREATE INDEX nodes_status_last_seen_idx ON nodes (status, last_seen);

-- Written in the same transaction as the UP -> DOWN transition. One row per failure epoch.
CREATE TABLE node_events_outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        uuid        NOT NULL,
  node_id         text        NOT NULL REFERENCES nodes (id),
  failure_epoch   bigint      NOT NULL,
  status          text        NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED')),
  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until     timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  CONSTRAINT outbox_event_id_key UNIQUE (event_id),
  CONSTRAINT outbox_node_epoch_key UNIQUE (node_id, failure_epoch)
);
CREATE INDEX outbox_due_idx ON node_events_outbox (status, next_attempt_at);
