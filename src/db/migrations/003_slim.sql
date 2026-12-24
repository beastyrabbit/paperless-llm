-- OCR moved to a Paperless parser plugin and catalog consolidation was removed.
-- Verified consolidation writes stay as ordinary field changes: they prove that this
-- service, not a person, last set the value.
DELETE FROM changes WHERE kind='entity_create'
  OR (kind='consolidation_merge' AND (doc_id IS NULL OR status<>'applied'));
UPDATE changes SET proposal_id=NULL WHERE kind='consolidation_merge';
DELETE FROM proposals WHERE proposal_kind='merge';
DROP INDEX changes_batch;
ALTER TABLE changes DROP COLUMN batch_id;
ALTER TABLE changes DROP COLUMN kind;
ALTER TABLE proposals DROP COLUMN batch_id;
ALTER TABLE proposals DROP COLUMN proposal_kind;
DROP TABLE sources;
DROP TABLE aliases;
DROP TABLE runtime_state;
-- Rebuilt because SQLite cannot change a CHECK constraint. 'links' is the document-link job.
ALTER TABLE jobs RENAME TO jobs_v2;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  doc_id INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('metadata','links')),
  state TEXT NOT NULL CHECK (state IN ('queued','running','retry_wait','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  next_attempt_at TEXT,
  response_json TEXT,
  usage_json TEXT,
  config_hash TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO jobs SELECT id,idempotency_key,doc_id,stage,state,attempts,lease_owner,
  lease_expires_at,next_attempt_at,response_json,usage_json,config_hash,last_error,
  created_at,updated_at FROM jobs_v2 WHERE stage='metadata' AND state<>'uncertain';
DROP TABLE jobs_v2;
CREATE INDEX jobs_ready ON jobs(state, next_attempt_at, lease_expires_at);
