import { enqueue, type Job } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { id, json, now } from "../util.js";
import type { Context } from "./context.js";

/** Prefix of the job keys for old documents, followed by the batch. */
export const BACKFILL = "backfill:";
/** Prefix of the job keys for documents that started by themselves. */
export const NEW = "new:";
/** The last_error of finished OCR jobs whose document still has no text from Mistral. */
export const NO_TEXT = "no text";
/** Prefix of the job keys for documents that carry the request tag. */
export const TAGGED = "metadata:";
/** Old documents lose their text until Mistral has read them, so only a few wait at a time. */
const READ_AT_ONCE = 10;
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
/** The text a document had before Mistral reads it again. It is only kept until then. */
export const savedText = (ctx: Context, docId: number) => read(ctx, `text:${docId}`);
export const documentsWithSavedText = (ctx: Context) =>
  (
    ctx.db
      .prepare("SELECT key FROM service_state WHERE key LIKE 'text:%'")
      .pluck()
      .all() as string[]
  ).map((key) => Number(key.slice(5)));
export function saveText(ctx: Context, docId: number, text?: string) {
  if (text) write(ctx, `text:${docId}`, text);
  else ctx.db.prepare("DELETE FROM service_state WHERE key=?").run(`text:${docId}`);
}
/** Documents from before this service was started for the first time. */
export const isOld = (ctx: Context, { added }: Pick<PaperlessDocument, "added">) =>
  Date.parse(added) < Date.parse(read(ctx, "new_since") ?? now());

/**
 * Whether new documents start by themselves. It is off until a person turns it on, so that the first
 * documents can be tried one by one.
 */
export const isAutomatic = (ctx: Context) => read(ctx, "automatic") === "on";
export function setAutomatic(ctx: Context, on: boolean) {
  write(ctx, "automatic", on ? "on" : "off");
  // The next look at the archive starts what has arrived in the meantime.
  if (on) ctx.db.prepare("DELETE FROM service_state WHERE key='archive_synced'").run();
  else withdrawAutomatic(ctx);
}
/** True for a job nobody asked for by hand. */
export const isAutomaticJob = ({ idempotency_key }: Job) =>
  idempotency_key.startsWith(NEW) || idempotency_key.startsWith(TAGGED);
/** True for a job meta whose document was sent to Mistral since the job exists. */
const SENT_TO_MISTRAL = `EXISTS (SELECT 1 FROM jobs ocr WHERE ocr.stage='ocr' AND ocr.doc_id=meta.doc_id
  AND ocr.attempts>0 AND (ocr.state<>'done' OR ocr.updated_at>=meta.created_at))`;
/** True if the job started by itself, the switch is off by now, and nothing has been sent for it. */
export const isWithdrawn = (ctx: Context, job: Job) =>
  isAutomaticJob(job) &&
  !isAutomatic(ctx) &&
  !ctx.db.prepare(`SELECT 1 FROM jobs meta WHERE id=? AND ${SENT_TO_MISTRAL}`).get(job.id);
/** Withdraws what started by itself, as long as nothing has been sent for it. */
export const withdrawAutomatic = (ctx: Context) => withdraw(ctx, NEW, TAGGED);
/**
 * Withdraws jobs nothing has been sent for. Everything else is finished. A document whose old text
 * is put aside already gets it back from the queue, like one Mistral found no text in.
 */
function withdraw(ctx: Context, ...prefixes: string[]) {
  const byKey = prefixes.map((prefix) => `idempotency_key LIKE '${prefix}%'`).join(" OR ");
  return ctx.db.transaction(() => {
    const documents = ctx.db
      .prepare(
        `DELETE FROM jobs AS meta WHERE (${byKey})
          AND state IN ('queued','retry_wait') AND response_json IS NULL
          AND NOT ${SENT_TO_MISTRAL}
          RETURNING doc_id`,
      )
      .pluck()
      .all() as number[];
    const unread = ctx.db.prepare(
      "UPDATE jobs SET state='done',last_error=?,next_attempt_at=NULL WHERE stage='ocr' AND state<>'done' AND doc_id=?",
    );
    for (const docId of documents) unread.run(NO_TEXT, docId);
    return documents.length;
  })();
}
/** Documents that arrived while new ones did not start by themselves. */
export const countHeldBack = (ctx: Context) =>
  ctx.db
    .prepare(
      `SELECT count(*) FROM (${DOCUMENTS}) WHERE standing='offen' AND julianday(added)>=julianday(?)`,
    )
    .pluck()
    .get(read(ctx, "new_since") ?? now()) as number;

/** Keeps the local list of all documents fresh enough for the pages. */
export async function syncArchive(ctx: Context, maxAgeMs = SYNC_EVERY_MS) {
  if (!read(ctx, "new_since")) write(ctx, "new_since", now());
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
  if (isAutomatic(ctx)) requestNew(ctx, documents);
  // An empty list is more likely a missing permission than an empty archive.
  if (documents.length) await forgetDeleted(ctx);
}
/** Shows the new values at once, not only after the next look at the whole archive. */
export function refreshDocument(
  ctx: Context,
  doc: PaperlessDocument,
  type?: string,
  sender?: string,
) {
  ctx.db
    .prepare("UPDATE documents SET title=?,document_type=?,correspondent=? WHERE id=?")
    .run(doc.title, type ?? null, sender ?? null, doc.id);
}
/** New documents are processed without anyone asking for it. */
function requestNew(ctx: Context, documents: PaperlessDocument[]) {
  const known = ctx.db.prepare("SELECT 1 FROM jobs WHERE doc_id=? AND stage='metadata'");
  for (const doc of documents)
    if (!isOld(ctx, doc) && !known.get(doc.id))
      enqueue(ctx.db, doc.id, "metadata", `${NEW}${doc.id}`, ctx.configHash);
}

/** Drops open jobs of documents that were deleted in Paperless. */
async function forgetDeleted(ctx: Context) {
  const missing = ctx.db
    .prepare(
      "SELECT DISTINCT doc_id FROM jobs WHERE doc_id<>0 AND (state IN ('queued','retry_wait','failed') OR stage='ocr' AND state='running') AND doc_id NOT IN (SELECT id FROM documents)",
    )
    .pluck()
    .all() as number[];
  const forget = ctx.db.prepare(
    "DELETE FROM jobs WHERE doc_id=? AND state<>'done' AND NOT (stage='metadata' AND state='running')",
  );
  // The list may be older than the document, so only a clear answer counts.
  for (const docId of missing) {
    if (!(await ctx.paperless.findDocument(docId))) forget.run(docId);
  }
  const listed = ctx.db.prepare("SELECT 1 FROM documents WHERE id=?");
  const unlisted = documentsWithSavedText(ctx).filter((docId) => !listed.get(docId));
  if (!unlisted.length) return;
  // From the trash a document can come back, and then it needs its text.
  const trashed = await ctx.paperless.listTrash().catch(() => unlisted);
  for (const docId of unlisted)
    if (!trashed.includes(docId) && !(await ctx.paperless.findDocument(docId)))
      saveText(ctx, docId);
}

/** `liest` is with Mistral, `laeuft` is in one of the other steps right now. */
export type Standing = "fertig" | "laeuft" | "liest" | "wartet" | "fehler" | "offen";
/** Where a document stands. The first rule that applies wins. */
const STANDING = `CASE
  WHEN ocr.state IN ('queued','running') THEN 'liest'
  WHEN ocr.state='retry_wait' THEN 'wartet'
  WHEN meta.state='running' THEN 'laeuft'
  WHEN meta.state IN ('queued','retry_wait') THEN 'wartet'
  WHEN meta.state='failed' THEN 'fehler'
  WHEN meta.state='done' THEN 'fertig'
  ELSE 'offen' END`;
const DOCUMENTS = `SELECT d.*, ${STANDING} AS standing, 
    meta.id AS metadata_job, meta.updated_at AS finished, meta.rowid_ AS queued, ocr.id AS ocr_job, coalesce(ocr.state,'done')<>'done' AS job_is_ocr
  FROM documents d
  LEFT JOIN jobs ocr ON ocr.idempotency_key='ocr:'||d.id
  LEFT JOIN (SELECT *, max(rowid) AS rowid_ FROM jobs WHERE stage='metadata' GROUP BY doc_id) meta
    ON meta.doc_id=d.id`;
export interface ArchiveDocument {
  id: number;
  title: string;
  added: string;
  document_type: string | null;
  correspondent: string | null;
  standing: Standing;
  metadata_job: string | null;
  ocr_job: string | null;
  /** The document hangs in the text recognition, not in the fields. */
  job_is_ocr: number;
}
export function countStandings(ctx: Context): Record<Standing, number> {
  const counts = { fertig: 0, laeuft: 0, liest: 0, wartet: 0, fehler: 0, offen: 0 };
  const rows = ctx.db
    .prepare(`SELECT standing, count(*) n FROM (${DOCUMENTS}) GROUP BY standing`)
    .all() as { standing: Standing; n: number }[];
  for (const { standing, n } of rows) counts[standing] = n;
  return counts;
}
export function findDocuments(
  ctx: Context,
  filter: { standings?: Standing[]; query?: string; id?: number; limit: number },
) {
  const query = filter.query?.trim() ?? "";
  return ctx.db
    .prepare(
      `SELECT * FROM (${DOCUMENTS}) WHERE (@only IS NOT NULL OR standing IN (SELECT value FROM json_each(@standings)))
        AND (@only IS NULL OR id=@only)
        AND (@query='' OR id=@id OR @id=-1 AND (instr(lower(title),lower(@query))>0 OR instr(lower(coalesce(correspondent,'')),lower(@query))>0))
        ORDER BY CASE standing WHEN 'fehler' THEN 0 WHEN 'laeuft' THEN 1 WHEN 'liest' THEN 2 WHEN 'wartet' THEN 3 ELSE 4 END,
          CASE standing WHEN 'fertig' THEN finished END DESC, CASE WHEN standing='wartet' THEN queued END, added DESC
        LIMIT @limit`,
    )
    .all({
      standings: json(filter.standings ?? []),
      query,
      id: /^\d+$/.test(query) ? Number(query) : -1,
      only: filter.id ?? null,
      limit: filter.limit,
    }) as ArchiveDocument[];
}

/** New old documents may start while few of them wait for Mistral. */
export function mayReadMore(ctx: Context) {
  const waiting = ctx.db
    .prepare("SELECT count(*) FROM jobs WHERE stage='ocr' AND state NOT IN ('done','failed')")
    .pluck()
    .get() as number;
  return waiting < READ_AT_ONCE;
}
/** Queues documents nobody has worked on yet, the newest first. */
export function startBackfill(ctx: Context, size: number) {
  const documents = ctx.db
    .prepare(`SELECT id FROM (${DOCUMENTS}) WHERE standing='offen' ORDER BY added DESC LIMIT ?`)
    .pluck()
    .all(size) as number[];
  const batch = id();
  ctx.db.transaction(() => {
    for (const docId of documents)
      enqueue(ctx.db, docId, "metadata", `${BACKFILL}${batch}:${docId}`, ctx.configHash);
  })();
  return documents.length;
}
/** Processes one document, also if it is finished or failed. False if it is unknown or in work. */
export function processOne(ctx: Context, docId: number) {
  const [doc] = findDocuments(ctx, { id: docId, limit: 1 });
  if (!doc || ["laeuft", "liest", "wartet"].includes(doc.standing)) return false;
  // Not part of a batch, so it does not wait behind one.
  enqueue(ctx.db, docId, "metadata", `pick:${id()}`, ctx.configHash);
  return true;
}
/** Takes back what has not started. The running document is finished. */
export const stopBackfill = (ctx: Context) => withdraw(ctx, BACKFILL);
export interface Batch {
  size: number;
  finished: number;
  open: number;
  started: string;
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
  };
}
