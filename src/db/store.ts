import { id, json, now } from "../util.js";
import type { DB } from "./db.js";

export type EntityKind = "correspondent" | "tag" | "document_type";
export interface Job {
  id: string;
  idempotency_key: string;
  doc_id: number;
  stage: "metadata" | "ocr" | "links";
  /** retry_wait continues by itself, waiting needs a decision by a person. */
  state: "queued" | "running" | "retry_wait" | "waiting" | "done" | "failed";
  attempts: number;
  /** Attempts with an unusable answer. Outages do not count. */
  failures: number;
  /** 1 if the request tag could not be removed. While it is still there, it is no new request. */
  tag_left: 0 | 1;
  lease_owner: string | null;
  lease_expires_at: string | null;
  next_attempt_at: string | null;
  response_json: string | null;
  usage_json: string | null;
  config_hash: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}
export interface Change {
  id: string;
  doc_id: number | null;
  proposal_id: string | null;
  field_name: string;
  original_value_json: string | null;
  proposed_value_json: string | null;
  evidence_quote: string | null;
  confidence: number | null;
  check_results_json: string | null;
  status: "staged" | "applied" | "rejected" | "failed";
  applied_at: string | null;
  verified_at: string | null;
  created_at: string;
}
export interface Proposal {
  id: string;
  entity_kind: EntityKind;
  dedup_key: string;
  payload_json: string;
  score: number | null;
  evidence_json: string | null;
  status: "pending" | "approved" | "rejected";
  created_at: string;
  resolved_at: string | null;
}
export const getJob = (db: DB, jobId: string) =>
  db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId) as Job | undefined;
export function enqueue(
  db: DB,
  docId: number,
  stage: Job["stage"],
  key: string,
  configHash: string,
) {
  db.prepare(
    "INSERT OR IGNORE INTO jobs(id,idempotency_key,doc_id,stage,state,config_hash,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?)",
  ).run(id(), key, docId, stage, configHash, now(), now());
  return db.prepare("SELECT * FROM jobs WHERE idempotency_key=?").get(key) as Job;
}
export function updateJob(db: DB, jobId: string, fields: Partial<Omit<Job, "id">>) {
  const data = { ...fields, updated_at: now() };
  const keys = Object.keys(data);
  db.prepare(`UPDATE jobs SET ${keys.map((key) => `${key}=?`).join(",")} WHERE id=?`).run(
    ...keys.map((key) => data[key as keyof typeof data]),
    jobId,
  );
}
export function recordChange(
  db: DB,
  change: {
    docId?: number;
    proposalId?: string;
    field: string;
    original: unknown;
    proposed: unknown;
    evidence?: string | null;
    confidence?: number;
    checks?: unknown;
    status?: Change["status"];
  },
) {
  const changeId = id();
  db.prepare(
    "INSERT INTO changes(id,doc_id,proposal_id,field_name,original_value_json,proposed_value_json,evidence_quote,confidence,check_results_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    changeId,
    change.docId ?? null,
    change.proposalId ?? null,
    change.field,
    json(change.original ?? null),
    json(change.proposed ?? null),
    change.evidence ?? null,
    change.confidence ?? null,
    json(change.checks ?? {}),
    change.status ?? "staged",
    now(),
  );
  return changeId;
}
export function propose(
  db: DB,
  entityKind: EntityKind,
  key: string,
  payload: unknown,
  score?: number,
  evidence?: unknown,
) {
  db.prepare(
    "INSERT OR IGNORE INTO proposals(id,entity_kind,dedup_key,payload_json,score,evidence_json,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)",
  ).run(id(), entityKind, key, json(payload), score ?? null, json(evidence ?? {}), now());
  return db.prepare("SELECT * FROM proposals WHERE dedup_key=?").get(key) as Proposal;
}
