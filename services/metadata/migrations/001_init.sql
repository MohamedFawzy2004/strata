-- Metadata service private schema: file manifests, chunk catalog and authoritative replica locations.
-- owner_id is a value verified through Auth over REST, never a foreign key into another database.
CREATE TABLE files (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id        bigint      NOT NULL CHECK (owner_id > 0),
  filename        text        NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  size            bigint      NOT NULL DEFAULT 0 CHECK (size >= 0),
  status          text        NOT NULL CHECK (status IN ('UPLOADING', 'AVAILABLE', 'FAILED', 'DELETING', 'DELETED')),
  file_hash       text        CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  expected_rf     smallint    NOT NULL CHECK (expected_rf BETWEEN 1 AND 3),
  idempotency_key text        CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_owner_listing_idx ON files (owner_id, status, id DESC);
CREATE INDEX files_status_updated_idx ON files (status, updated_at);
CREATE UNIQUE INDEX files_owner_idempotency_key ON files (owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Chunks are immutable once hashed. version counts changes to the replica set (optimistic concurrency).
CREATE TABLE chunks (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file_id       bigint  NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  chunk_no      integer NOT NULL CHECK (chunk_no >= 0),
  hash          text    NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  size          integer NOT NULL CHECK (size BETWEEN 1 AND 1048576),
  version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  planned_nodes text[]  NOT NULL DEFAULT '{}',
  CONSTRAINT chunks_file_chunk_no_key UNIQUE (file_id, chunk_no)
);

-- Only verified, current copies are stored here; a row exists only after the node's receipt matched.
CREATE TABLE chunk_locations (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chunk_id    bigint      NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,
  node_id     text        NOT NULL CHECK (node_id ~ '^storage-[0-9]{1,2}$'),
  state       text        NOT NULL DEFAULT 'VERIFIED' CHECK (state IN ('VERIFIED')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chunk_locations_chunk_node_key UNIQUE (chunk_id, node_id)
);
CREATE INDEX chunk_locations_node_chunk_idx ON chunk_locations (node_id, chunk_id);

-- Durable cleanup of physical copies that are no longer referenced (delete, failed upload, replaced replica).
-- No FK to chunks: the job must outlive the chunk row it cleans up after.
CREATE TABLE cleanup_queue (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chunk_id    bigint      NOT NULL,
  node_id     text        NOT NULL CHECK (node_id ~ '^storage-[0-9]{1,2}$'),
  reason      text        NOT NULL CHECK (reason IN ('FILE_DELETED', 'UPLOAD_FAILED', 'REPLACED')),
  status      text        NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE')),
  attempts    integer     NOT NULL DEFAULT 0,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT cleanup_queue_target_key UNIQUE (chunk_id, node_id, reason)
);
CREATE INDEX cleanup_queue_due_idx ON cleanup_queue (status, next_run_at);
