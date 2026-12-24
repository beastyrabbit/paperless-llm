import { enqueue, type Job, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { id, NetworkError, now } from "../util.js";
import { serviceTags } from "./apply.js";
import { isOld, savedText, saveText } from "./archive.js";
import type { Context } from "./context.js";
import { ocrState } from "./ocrState.js";

const HOUR = 3_600_000;
/** Paperless answers at once and reads the document later. */
const PATIENCE = HOUR / 4;
const PER_TICK = 20;
/** The last_error of finished jobs for documents that have nothing to read, for example a photo. */
export const NO_TEXT = "no text";
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const keyOf = (docId: number) => `ocr:${docId}`;
const jobOf = (ctx: Context, docId: number) =>
  ctx.db.prepare("SELECT * FROM jobs WHERE idempotency_key=?").get(keyOf(docId)) as Job | undefined;

/** True for an old document whose text may still come from another text recognition. */
export function needsReading(ctx: Context, doc: PaperlessDocument) {
  // Mistral does not read other kinds of files, for example e-mails.
  const scan = /^(application\/pdf|image\/)/.test(doc.mime_type ?? "");
  return scan && isOld(ctx, doc) && !jobOf(ctx, doc.id);
}
/** Puts an old document into the queue. The plugin only replaces a text that is marked as open. */
export async function startReading(ctx: Context, doc: PaperlessDocument) {
  saveText(ctx, doc.id, doc.content);
  await ctx.paperless.setText(doc.id, "[OCR pending: not read yet]");
  enqueue(ctx.db, doc.id, "ocr", keyOf(doc.id), ctx.configHash);
}
/** Documents that show the plugin's marker, and those this queue still has open. */
export async function waitingForText(ctx: Context) {
  const marked = await ctx.paperless.listDocuments({
    content__istartswith: "[OCR ",
    truncate_content: "true",
  });
  const open = ctx.db
    .prepare("SELECT doc_id FROM jobs WHERE stage='ocr' AND state<>'done' LIMIT 1000")
    .all() as { doc_id: number }[];
  const known = new Set(marked.map(({ id }) => id));
  const others = open.map(({ doc_id }) => doc_id).filter((id) => !known.has(id));
  return [...marked, ...(await ctx.paperless.listByIds(others))];
}
/** Ends the work on a document Mistral cannot read, and gives it back the text it had before. */
export async function giveUpReading(ctx: Context, docId: number) {
  const text = savedText(ctx, docId);
  if (text) await ctx.paperless.setText(docId, text);
  await finishWithoutText(ctx, docId);
}
/** Ends the work on a document that has no text to read. */
export async function finishWithoutText(ctx: Context, docId: number) {
  await serviceTags(ctx, docId, "clean");
  saveText(ctx, docId, undefined);
  const done = { state: "done", last_error: NO_TEXT, next_attempt_at: null } as const;
  updateJob(ctx.db, enqueue(ctx.db, docId, "ocr", keyOf(docId), ctx.configHash).id, done);
  // Without a finished job the document would count as one nobody has worked on.
  updateJob(
    ctx.db,
    enqueue(ctx.db, docId, "metadata", `metadata:${docId}:${id()}`, ctx.configHash).id,
    done,
  );
  ctx.db
    .prepare(
      "UPDATE jobs SET state='done',last_error=?,next_attempt_at=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state IN ('queued','retry_wait')",
    )
    .run(NO_TEXT, now(), docId);
}
/** Schedules the next attempt for a document without text. */
export function recordMissingText(ctx: Context, doc: PaperlessDocument) {
  const ocr = ocrState(doc.content);
  if (ocr.state === "ready") return;
  const known = jobOf(ctx, doc.id);
  // An attempt is still running, or someone just asked for one.
  if (known?.state === "queued") return;
  if (known?.state === "running" && (known.lease_expires_at ?? "") > now()) return;
  const started = known && known.state !== "done" ? known.next_attempt_at : null;
  const blocked = ocr.state === "blocked";
  updateJob(ctx.db, enqueue(ctx.db, doc.id, "ocr", keyOf(doc.id), ctx.configHash).id, {
    state: blocked ? "failed" : "retry_wait",
    last_error: ocr.reason,
    lease_expires_at: null,
    next_attempt_at: blocked ? null : (started ?? later(HOUR)),
  });
}
async function record(ctx: Context, doc: PaperlessDocument, requested: boolean) {
  if (ocrState(doc.content).state !== "blank") return recordMissingText(ctx, doc);
  if (requested || jobOf(ctx, doc.id)?.last_error !== NO_TEXT) await finishWithoutText(ctx, doc.id);
}
/**
 * Keeps documents without text in the queue until Mistral has read them. The plugin in Paperless
 * reads and accounts for them. This only asks again, once an hour, for as long as it takes.
 */
export async function tendOcrQueue(
  ctx: Context,
  marked: PaperlessDocument[],
  requested: PaperlessDocument[],
) {
  const waiting = new Map(
    [...marked, ...requested]
      .filter(({ content }) => ocrState(content).state !== "ready")
      .map((doc) => [doc.id, doc]),
  );
  const wanted = new Set(requested.map((doc) => doc.id));
  for (const doc of waiting.values()) await record(ctx, doc, wanted.has(doc.id));
  const jobs = ctx.db
    .prepare("SELECT * FROM jobs WHERE stage='ocr' AND state<>'done' ORDER BY next_attempt_at")
    .all() as Job[];
  const wake = ctx.db.prepare(
    "UPDATE jobs SET next_attempt_at=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state='retry_wait'",
  );
  let started = 0;
  for (const job of jobs) {
    if (!waiting.has(job.doc_id)) {
      // The text has arrived, or the document is gone.
      updateJob(ctx.db, job.id, { state: "done", last_error: null, lease_expires_at: null });
      saveText(ctx, job.doc_id, undefined);
      wake.run(now(), job.doc_id);
      continue;
    }
    const due =
      job.state === "queued" ||
      (job.state === "retry_wait" && (job.next_attempt_at ?? "") <= now());
    if (!due || started >= PER_TICK) continue;
    started++;
    updateJob(ctx.db, job.id, {
      state: "running",
      attempts: job.attempts + 1,
      lease_expires_at: later(PATIENCE),
      next_attempt_at: later(HOUR),
    });
    try {
      await ctx.paperless.reprocess(job.doc_id);
    } catch (error) {
      // One refused document must not hold up the others. It has its turn again in an hour.
      updateJob(ctx.db, job.id, { state: "retry_wait", lease_expires_at: null });
      // Paperless itself is down. The others would only wait for the same timeout.
      if (error instanceof NetworkError) throw error;
    }
  }
}
