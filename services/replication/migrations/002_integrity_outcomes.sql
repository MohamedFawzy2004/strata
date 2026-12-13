-- Integrity scan outcomes (ADR 0011). Only CONFIRMED evidence (two matching reads: storage OBJECT_NOT_FOUND,
-- or a digest mismatch) removes a replica, and only when another copy verified in the same scan.
-- Unreachable (no response) and unknown (5xx, foreign 404, identity mismatch) never count as missing or healthy.
ALTER TABLE integrity_scans ADD COLUMN unreachable  integer NOT NULL DEFAULT 0;
ALTER TABLE integrity_scans ADD COLUMN unknown      integer NOT NULL DEFAULT 0;
ALTER TABLE integrity_scans ADD COLUMN inconclusive integer NOT NULL DEFAULT 0;
-- One worker per scan page: a leased claim, released or expired (another pod continues from cursor_id).
ALTER TABLE integrity_scans ADD COLUMN claim_token uuid;
ALTER TABLE integrity_scans ADD COLUMN lease_until timestamptz;
CREATE INDEX integrity_scans_running_idx ON integrity_scans (created_at) WHERE status = 'RUNNING';
