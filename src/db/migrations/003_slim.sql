-- OCR moved to a Paperless parser plugin, catalog consolidation and the manual review were removed.
-- Verified writes stay. They prove that this service, not a person, last set a value.
CREATE TABLE changes_new (
  id TEXT PRIMARY KEY,
  doc_id INTEGER NOT NULL,
  field_name TEXT NOT NULL,
  original_value_json TEXT,
  proposed_value_json TEXT,
  evidence_quote TEXT,
  confidence REAL,
  check_results_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('staged','applied','rejected','failed')),
  applied_at TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO changes_new SELECT id,doc_id,field_name,original_value_json,proposed_value_json,
  evidence_quote,confidence,check_results_json,status,applied_at,verified_at,created_at
  FROM changes WHERE doc_id IS NOT NULL AND status='applied' AND kind<>'entity_create';
DROP TABLE changes;
ALTER TABLE changes_new RENAME TO changes;
CREATE INDEX changes_document ON changes(doc_id,status);
DROP TABLE proposals;
DROP TABLE aliases;
DROP TABLE runtime_state;
-- 'ocr' waits for text from Mistral, 'links' is the document-link job. Every document is processed
-- once more by the new steps, so earlier jobs are not kept.
DROP TABLE jobs;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  doc_id INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('metadata','ocr','links')),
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
  updated_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  tag_left INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX jobs_ready ON jobs(state, next_attempt_at, lease_expires_at);
CREATE INDEX jobs_document ON jobs(doc_id, stage);
-- Mistral has read these already.
INSERT INTO jobs(id,idempotency_key,doc_id,stage,state,config_hash,created_at,updated_at)
  SELECT 'ocr-' || doc_id,'ocr:' || doc_id,doc_id,'ocr','done','',updated_at,updated_at
  FROM sources WHERE ocr_status='done';
DROP TABLE sources;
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
