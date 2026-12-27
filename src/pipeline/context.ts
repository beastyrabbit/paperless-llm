import type { Config, Secrets } from "../config/index.js";
import type { DB } from "../db/db.js";
import type { PaperlessClient } from "../paperless/client.js";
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
/** A value to write. Nobody looks at it before, so it has passed every check. */
export interface Candidate {
  field: string;
  value: unknown;
  confidence?: number;
  evidenceQuote?: string | null;
  checks?: Record<string, unknown>;
}
