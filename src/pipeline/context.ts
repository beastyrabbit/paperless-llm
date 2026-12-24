import type { Config, Secrets } from "../config/index.js";
import type { DB } from "../db/db.js";
import type { EntityKind } from "../db/store.js";
import type { Catalog, PaperlessClient } from "../paperless/client.js";
import type { DecisionClient } from "../providers/decisions.js";
import type { LlmClient } from "../providers/llm.js";

export interface Context {
  db: DB;
  config: Config;
  configHash: string;
  secrets?: Secrets;
  paperless: PaperlessClient;
  decisions: DecisionClient;
  llm: LlmClient;
}
export interface Candidate {
  field: string;
  value: unknown;
  /** Safe enough to be written without a person looking at it. */
  passed: boolean;
  confidence?: number;
  evidenceQuote?: string | null;
  newEntity?: { kind: EntityKind; name: string };
  checks?: Record<string, unknown>;
}
export const entitiesOf = (catalog: Catalog, kind: EntityKind) => {
  if (kind === "correspondent") return catalog.correspondents;
  return kind === "document_type" ? catalog.document_types : catalog.tags;
};
