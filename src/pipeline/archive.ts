import type { Job } from "../db/store.js";
import { id, now } from "../util.js";
import type { Context } from "./context.js";

/** Prefix of the job keys for old documents, followed by the batch. */
export const BACKFILL = "backfill:";
/** Old documents pause while this many documents wait for a decision. */
export const PAUSE_AT = 20;
const SYNC_EVERY_MS = 300_000;

const read = (ctx: Context, key: string) =>
  (
    ctx.db.prepare("SELECT value FROM service_state WHERE key=?").get(key) as
      | { value: string }
      | undefined
  )?.value;
const write = (ctx: Context, key: string, value: string) =>
  ctx.db
    .prepare(
      "INSERT INTO service_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(key, value);
export const lastSync = (ctx: Context) => read(ctx, "archive_synced");

/** Keeps the local list of all documents fresh enough for the pages. */
export async function syncArchive(ctx: Context, maxAgeMs = SYNC_EVERY_MS) {
  const last = lastSync(ctx);
  if (last && Date.now() - Date.parse(last) < maxAgeMs) return;
  const [documents, types, correspondents] = await Promise.all([
    ctx.paperless.listOverview(),
    ctx.paperless.listEntities("document_type"),
    ctx.paperless.listEntities("correspondent"),
  ]);
  const names = (entities: { id: number; name: string }[]) =>
    new Map(entities.map((entity) => [entity.id, entity.name]));
  const typeNames = names(types);
  const senderNames = names(correspondents);
  ctx.db.transaction(() => {
    ctx.db.prepare("DELETE FROM documents").run();
    const insert = ctx.db.prepare(
      "INSERT OR REPLACE INTO documents(id,title,added,document_type,correspondent) VALUES(?,?,?,?,?)",
    );
    for (const doc of documents)
      insert.run(
        doc.id,
        doc.title,
        doc.added,
        typeNames.get(doc.document_type ?? 0) ?? null,
        senderNames.get(doc.correspondent ?? 0) ?? null,
      );
    write(ctx, "archive_synced", now());
  })();
  // An empty list is more likely a missing permission than an empty archive.
  if (documents.length) await forgetDeleted(ctx);
}

/** Nobody can decide about a document that was deleted in Paperless. */
async function forgetDeleted(ctx: Context) {
  const missing = ctx.db
    .prepare(
      `SELECT doc_id FROM changes WHERE status IN ('staged','failed') AND doc_id NOT IN (SELECT id FROM documents)
        UNION SELECT doc_id FROM jobs WHERE doc_id<>0 AND state IN ('queued','retry_wait','waiting','failed')
        AND doc_id NOT IN (SELECT id FROM documents)`,
    )
    .pluck()
    .all() as number[];
  // The list may be older than the document, so only a clear answer counts.
  for (const docId of missing) await forgetIfDeleted(ctx, docId);
}
/** Closes everything that is open about a document Paperless does not have any more. */
export async function forgetIfDeleted(ctx: Context, docId: number): Promise<boolean> {
  if (await ctx.paperless.findDocument(docId)) return false;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        "UPDATE changes SET status='rejected' WHERE doc_id=? AND status IN ('staged','failed')",
      )
      .run(docId);
    ctx.db
      .prepare("DELETE FROM jobs WHERE doc_id=? AND state NOT IN ('running','done')")
      .run(docId);
  })();
  return true;
}

export type Standing = "fertig" | "dir" | "laeuft" | "text" | "fehler" | "offen";
/** Where a document stands. The first rule that applies wins. */
const STANDING = `CASE
  WHEN ocr.state='failed' THEN 'fehler'
  WHEN ocr.state IN ('queued','running','retry_wait') THEN 'text'
  WHEN meta.state='waiting' OR held.n>0 THEN 'dir'
  WHEN meta.state IN ('queued','running','retry_wait') THEN 'laeuft'
  WHEN meta.state='failed' THEN 'fehler'
  WHEN meta.state='done' THEN 'fertig'
  ELSE 'offen' END`;
const DOCUMENTS = `SELECT d.*, ${STANDING} AS standing, coalesce(held.n,0) AS held,
    meta.id AS metadata_job, ocr.id AS ocr_job, coalesce(ocr.state,'done')<>'done' AS job_is_ocr
  FROM documents d
  LEFT JOIN jobs ocr ON ocr.idempotency_key='ocr:'||d.id
  LEFT JOIN (SELECT *, max(rowid) FROM jobs WHERE stage='metadata' GROUP BY doc_id) meta
    ON meta.doc_id=d.id
  LEFT JOIN (SELECT doc_id, count(*) n FROM changes WHERE status IN ('staged','failed')
    GROUP BY doc_id) held ON held.doc_id=d.id`;
export interface ArchiveDocument {
  id: number;
  title: string;
  added: string;
  document_type: string | null;
  correspondent: string | null;
  standing: Standing;
  held: number;
  metadata_job: string | null;
  ocr_job: string | null;
  /** The document hangs in the text recognition, not in the fields. */
  job_is_ocr: number;
}
export function countStandings(ctx: Context): Record<Standing, number> {
  const counts = { fertig: 0, dir: 0, laeuft: 0, text: 0, fehler: 0, offen: 0 };
  const rows = ctx.db
    .prepare(`SELECT standing, count(*) n FROM (${DOCUMENTS}) GROUP BY standing`)
    .all() as { standing: Standing; n: number }[];
  for (const { standing, n } of rows) counts[standing] = n;
  return counts;
}
export function findDocuments(
  ctx: Context,
  filter: { standing?: Standing; query?: string; id?: number; limit: number },
) {
  const query = filter.query?.trim() ?? "";
  return ctx.db
    .prepare(
      `SELECT * FROM (${DOCUMENTS}) WHERE (@standing='' AND standing<>'offen' OR standing=@standing)
        AND (@only IS NULL OR id=@only)
        AND (@query='' OR id=@id OR instr(lower(title),lower(@query))>0 OR instr(lower(coalesce(correspondent,'')),lower(@query))>0)
        ORDER BY CASE standing WHEN 'fehler' THEN 0 WHEN 'text' THEN 1 WHEN 'laeuft' THEN 2 WHEN 'dir' THEN 3 ELSE 4 END, added DESC
        LIMIT @limit`,
    )
    .all({
      standing: filter.standing ?? "",
      query,
      id: /^\d+$/.test(query) ? Number(query) : -1,
      only: filter.id ?? null,
      limit: filter.limit,
    }) as ArchiveDocument[];
}

export const waitingForPerson = (ctx: Context) => countStandings(ctx).dir;
export const backfillMayRun = (ctx: Context) => waitingForPerson(ctx) < PAUSE_AT;
/** Queues documents nobody has worked on yet, the newest first. */
export function startBackfill(ctx: Context, size: number) {
  const documents = ctx.db
    .prepare(`SELECT id FROM (${DOCUMENTS}) WHERE standing='offen' ORDER BY added DESC LIMIT ?`)
    .all(size) as { id: number }[];
  const batch = id();
  const insert = ctx.db.prepare(
    "INSERT INTO jobs(id,idempotency_key,doc_id,stage,state,config_hash,created_at,updated_at) VALUES(?,?,?,'metadata','queued',?,?,?)",
  );
  const time = now();
  ctx.db.transaction(() => {
    for (const doc of documents)
      insert.run(id(), `${BACKFILL}${batch}:${doc.id}`, doc.id, ctx.configHash, time, time);
  })();
  return documents.length;
}
/** Takes back what has not started. The running document is finished. */
export const stopBackfill = (ctx: Context) =>
  ctx.db
    .prepare(
      `DELETE FROM jobs WHERE idempotency_key LIKE '${BACKFILL}%' AND state='queued' AND attempts=0`,
    )
    .run().changes;
export interface Batch {
  size: number;
  finished: number;
  open: number;
  started: string;
  paused: boolean;
}
export function currentBatch(ctx: Context): Batch | undefined {
  const last = ctx.db
    .prepare(
      `SELECT * FROM jobs WHERE idempotency_key LIKE '${BACKFILL}%' ORDER BY rowid DESC LIMIT 1`,
    )
    .get() as Job | undefined;
  if (!last) return;
  const batch = last.idempotency_key.split(":")[1];
  const { size, open } = ctx.db
    .prepare(
      "SELECT count(*) size, sum(state IN ('queued','running','retry_wait')) open FROM jobs WHERE idempotency_key LIKE ?",
    )
    .get(`${BACKFILL}${batch}:%`) as { size: number; open: number };
  return {
    size,
    open,
    finished: size - open,
    started: last.created_at,
    paused: open > 0 && !backfillMayRun(ctx),
  };
}
