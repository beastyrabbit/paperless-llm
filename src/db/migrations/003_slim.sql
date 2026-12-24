-- OCR moved to a Paperless parser plugin and catalog consolidation was removed.
-- Verified consolidation writes stay as ordinary field changes: they prove that this
-- service, not a person, last set the value.
DELETE FROM changes WHERE kind='entity_create'
  OR (kind='consolidation_merge' AND (doc_id IS NULL OR status<>'applied'));
UPDATE changes SET proposal_id=NULL WHERE kind='consolidation_merge';
DELETE FROM proposals WHERE proposal_kind='merge';
-- New tags are no longer proposed, and nothing could apply an old proposal.
DELETE FROM changes WHERE status='staged'
  AND proposal_id IN (SELECT id FROM proposals WHERE entity_kind='tag' AND status='pending');
UPDATE changes SET proposal_id=NULL
  WHERE proposal_id IN (SELECT id FROM proposals WHERE entity_kind='tag' AND status='pending');
DELETE FROM proposals WHERE entity_kind='tag' AND status='pending';
DROP INDEX changes_batch;
ALTER TABLE changes DROP COLUMN batch_id;
ALTER TABLE changes DROP COLUMN kind;
ALTER TABLE proposals DROP COLUMN batch_id;
ALTER TABLE proposals DROP COLUMN proposal_kind;
DROP TABLE sources;
DROP TABLE aliases;
DROP TABLE runtime_state;
-- Rebuilt because SQLite cannot change a CHECK constraint. 'ocr' waits for
-- text from Mistral, 'links' is the document-link job.
ALTER TABLE jobs RENAME TO jobs_v2;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  doc_id INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('metadata','ocr','links')),
  state TEXT NOT NULL CHECK (state IN ('queued','running','retry_wait','waiting','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  next_attempt_at TEXT,
  response_json TEXT,
  usage_json TEXT,
  config_hash TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  tag_left INTEGER NOT NULL DEFAULT 0
);
INSERT INTO jobs SELECT id,idempotency_key,doc_id,stage,state,attempts,lease_owner,
  lease_expires_at,next_attempt_at,response_json,usage_json,config_hash,last_error,
  created_at,updated_at,0,0 FROM jobs_v2 WHERE stage='metadata' AND state<>'uncertain';
DROP TABLE jobs_v2;
CREATE INDEX jobs_ready ON jobs(state, next_attempt_at, lease_expires_at);
-- What the archive looks like, so that pages work while Paperless is unreachable.
CREATE TABLE documents (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  added TEXT NOT NULL,
  document_type TEXT,
  correspondent TEXT
);
CREATE TABLE service_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX jobs_document ON jobs(doc_id, stage);
