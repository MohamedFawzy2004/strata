-- Replication service private schema: policy, repair tasks, NodeDown inbox and integrity scans.
CREATE TABLE replication_policies (
  id             smallint    PRIMARY KEY CHECK (id = 1),
  default_factor smallint    NOT NULL CHECK (default_factor BETWEEN 1 AND 3),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO replication_policies (id, default_factor) VALUES (1, 2);

CREATE TABLE replication_tasks (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chunk_id    bigint      NOT NULL CHECK (chunk_id > 0),
  source_node text,
  target_node text,
  failed_node text,
  status      text        NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  attempts    integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  cause       text        NOT NULL CHECK (cause IN ('NODE_DOWN', 'INTEGRITY', 'SWEEP')),
  event_id    uuid,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  claim_token uuid,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- At most one active repair per chunk: duplicate events and sweeps cannot double-schedule work.
CREATE UNIQUE INDEX replication_tasks_one_active_per_chunk
  ON replication_tasks (chunk_id) WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT');
CREATE INDEX replication_tasks_due_idx ON replication_tasks (status, next_run_at);
CREATE INDEX replication_tasks_created_idx ON replication_tasks (created_at DESC, id DESC);

-- Receiver-side deduplication of NodeDown events plus a durable scan cursor for crash resume.
CREATE TABLE node_down_inbox (
  event_id      uuid        PRIMARY KEY,
  node_id       text        NOT NULL,
  failure_epoch bigint      NOT NULL,
  cursor_id     bigint      NOT NULL DEFAULT 0,
  high_water_id bigint,
  status        text        NOT NULL DEFAULT 'SCANNING' CHECK (status IN ('SCANNING', 'DONE')),
  received_at   timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE INDEX node_down_inbox_status_idx ON node_down_inbox (status);

CREATE TABLE integrity_scans (
  id             uuid        PRIMARY KEY,
  file_id        bigint,
  status         text        NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'DONE', 'FAILED')),
  cursor_id      bigint      NOT NULL DEFAULT 0,
  checked        integer     NOT NULL DEFAULT 0,
  healthy        integer     NOT NULL DEFAULT 0,
  corrupt        integer     NOT NULL DEFAULT 0,
  missing        integer     NOT NULL DEFAULT 0,
  repairs_queued integer     NOT NULL DEFAULT 0,
  lost_chunks    integer     NOT NULL DEFAULT 0,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz
);
