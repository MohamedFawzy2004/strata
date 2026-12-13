-- When the node last changed status (UP at registration, DOWN at the failure transition), on the same
-- database clock as last_seen: the 15 s threshold is verifiable without trusting any observer's clock.
ALTER TABLE nodes ADD COLUMN status_changed_at timestamptz NOT NULL DEFAULT now();
