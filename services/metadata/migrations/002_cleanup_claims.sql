-- Cleanup/repair fencing (ADR 0010). A cleanup job is CLAIMED in a short transaction that holds the
-- chunk row lock and re-checks that the copy is unreferenced; the REST delete runs after commit.
-- While a claim exists, PUT /chunks/{id}/replicas refuses to re-add that node (409 CLEANUP_IN_PROGRESS).
-- Finishing a delete bumps chunks.version, so a repair that read the set before the delete is stale.
ALTER TABLE cleanup_queue DROP CONSTRAINT cleanup_queue_status_check;
ALTER TABLE cleanup_queue ADD CONSTRAINT cleanup_queue_status_check CHECK (status IN ('PENDING', 'CLAIMED', 'DONE'));
ALTER TABLE cleanup_queue ADD COLUMN claim_token uuid;
ALTER TABLE cleanup_queue ADD COLUMN claim_until timestamptz;
ALTER TABLE cleanup_queue ADD CONSTRAINT cleanup_queue_claim_shape CHECK ((status = 'CLAIMED') = (claim_token IS NOT NULL AND claim_until IS NOT NULL));
CREATE INDEX cleanup_queue_claimed_idx ON cleanup_queue (chunk_id, node_id) WHERE status = 'CLAIMED';
CREATE INDEX cleanup_queue_expired_claim_idx ON cleanup_queue (claim_until) WHERE status = 'CLAIMED';
