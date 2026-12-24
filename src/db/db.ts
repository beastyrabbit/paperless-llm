import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { proposalKey } from "../pipeline/shortlist.js";

export type DB = Database.Database;
export function openDb(path = "./data/paperless.db"): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
/**
 * Version 1.0.0 replaced the text Paperless had read by itself. Without its queue the service would
 * take that text for the one from Mistral.
 */
function refuseUnfinishedOcr(db: DB) {
  const waiting = db
    .prepare(
      `SELECT doc_id FROM sources WHERE ocr_status NOT IN ('done','failed','skipped')
        UNION SELECT doc_id FROM jobs WHERE stage='ocr' AND state NOT IN ('done','failed')`,
    )
    .pluck()
    .all();
  if (waiting.length)
    throw new Error(
      `version 1.0.0 has not finished the OCR of ${waiting.length} documents: ${waiting.join(", ")}. See "Upgrading from 1.0.0" in docs/user/operation.md. Nothing was changed.`,
    );
}
/** Version 1.0.0 ignored legal forms in these keys. What a person decided for a name must be found.
 * Where two names now share a key, the first one gets it. */
function renewProposalKeys(db: DB) {
  const proposals = db
    .prepare(
      "SELECT id,entity_kind kind,json_extract(payload_json,'$.name') name FROM proposals WHERE entity_kind<>'tag'",
    )
    .all() as { id: string; kind: string; name: string | null }[];
  const update = db.prepare("UPDATE OR IGNORE proposals SET dedup_key=? WHERE id=?");
  for (const { id, kind, name } of proposals) if (name) update.run(proposalKey(kind, name), id);
}
export function migrate(db: DB, directory = new URL("./migrations/", import.meta.url)) {
  const files = readdirSync(directory)
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();
  const current = db.pragma("user_version", { simple: true }) as number;
  const latest = Number(files.at(-1)?.split("_")[0] ?? 0);
  if (current > latest) throw new Error("Database schema is newer than this application");
  for (const file of files) {
    const version = Number(file.split("_")[0]);
    if (version <= current) continue;
    if (version === 3) refuseUnfinishedOcr(db);
    db.transaction(() => {
      db.exec(readFileSync(new URL(file, directory), "utf8"));
      if (version === 3) renewProposalKeys(db);
      db.pragma(`user_version = ${version}`);
    })();
  }
}
