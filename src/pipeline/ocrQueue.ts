import { enqueue, type Job, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { id, json, NetworkError, now, parseJson } from "../util.js";
import { serviceTags } from "./apply.js";
import { isAutomatic, isOld, savedText, saveText } from "./archive.js";
import type { Context } from "./context.js";
import { NOT_REQUESTED, ocrState } from "./ocrState.js";

const HOUR = 3_600_000;
/** When Mistral was asked for a document and when its text was there, kept with the job. */
export interface OcrTimes {
  asked?: string;
  read?: string;
}
/** Paperless answers at once and reads the document later. */
const PATIENCE = HOUR / 4;
const PER_TICK = 20;
/** The last_error of finished jobs for documents that have nothing to read, for example a photo. */
const NO_TEXT = "no text";
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const keyOf = (docId: number) => `ocr:${docId}`;
const jobOf = (ctx: Context, docId: number) =>
  ctx.db.prepare("SELECT * FROM jobs WHERE idempotency_key=?").get(keyOf(docId)) as Job | undefined;

/** Mistral does not read other kinds of files, for example e-mails. */
const isScan = (doc: PaperlessDocument) => /^(application\/pdf|image\/)/.test(doc.mime_type ?? "");
/** The queue has ended for this document, and Mistral found nothing. */
const wasGivenUp = (job?: Job) => job?.state === "done" && job.last_error === NO_TEXT;

/** True for an old document whose text may still come from another text recognition. */
function needsReading(ctx: Context, doc: PaperlessDocument) {
  const job = jobOf(ctx, doc.id);
  return isScan(doc) && isOld(ctx, doc) && (!job || wasGivenUp(job));
}
/** Asks for a new attempt. The plugin only replaces a text that is marked as open. */
async function readAnew(ctx: Context, doc: PaperlessDocument) {
  if (ocrState(doc.content).state === "ready") saveText(ctx, doc.id, doc.content);
  await ctx.paperless.setText(doc.id, "[OCR pending: not read yet]");
  updateJob(ctx.db, enqueue(ctx.db, doc.id, "ocr", keyOf(doc.id), ctx.configHash).id, {
    state: "queued",
    last_error: null,
  });
}
/**
 * True if the text can be used. Otherwise the document is put into the queue, or finished if there
 * is nothing to read.
 */
export async function hasText(ctx: Context, doc: PaperlessDocument): Promise<boolean> {
  if (ocrState(doc.content).state === "ready" && !needsReading(ctx, doc)) return true;
  await queue(ctx, doc, true);
  return false;
}
async function queue(ctx: Context, doc: PaperlessDocument, requested: boolean) {
  const ocr = ocrState(doc.content);
  const givenUp = wasGivenUp(jobOf(ctx, doc.id));
  if (givenUp && !requested) return;
  if (!doc.content.trim() && !isScan(doc)) return finish(ctx, doc.id, "done", NO_TEXT);
  if (givenUp || ocr.state === "ready") return readAnew(ctx, doc);
  if (ocr.state === "blank") return finish(ctx, doc.id, "done", NO_TEXT);
  if (ocr.state === "blocked") return finish(ctx, doc.id, "failed", ocr.reason);
  scheduleNext(ctx, doc.id, ocr.reason);
}
/**
 * Ends the work on a document Mistral found no text in or cannot read. An old document gets back
 * the text it had before, but no field is filled from it.
 */
async function finish(ctx: Context, docId: number, state: "done" | "failed", reason: string) {
  await serviceTags(ctx, docId, state === "done" ? "clean" : "failed");
  // Last, because from then on the text looks as if it could be used.
  const text = savedText(ctx, docId);
  if (text) await ctx.paperless.setText(docId, text);
  saveText(ctx, docId);
  const ended = { lease_expires_at: null, next_attempt_at: null };
  const ocr = enqueue(ctx.db, docId, "ocr", keyOf(docId), ctx.configHash);
  updateJob(ctx.db, ocr.id, { ...ended, state: "done", last_error: NO_TEXT });
  const waiting = ctx.db
    .prepare(
      "SELECT id FROM jobs WHERE doc_id=? AND stage='metadata' AND state IN ('queued','running','retry_wait')",
    )
    .pluck()
    .all(docId) as string[];
  // Without a job of its own the document would count as one nobody has worked on.
  if (!waiting.length)
    waiting.push(enqueue(ctx.db, docId, "metadata", `text:${id()}`, ctx.configHash).id);
  for (const jobId of waiting) updateJob(ctx.db, jobId, { ...ended, state, last_error: reason });
}
/** True if somebody asked for this document, or if documents start by themselves. */
const isWanted = (ctx: Context, docId: number) =>
  isAutomatic(ctx) ||
  ctx.db
    .prepare(
      "SELECT 1 FROM jobs WHERE doc_id=? AND stage='metadata' AND state IN ('queued','running','retry_wait')",
    )
    .get(docId) !== undefined;
/** Documents that show the plugin's marker, and those this queue still has open. */
export async function waitingForText(ctx: Context) {
  const found = await ctx.paperless.listDocuments({
    content__istartswith: "[OCR ",
    truncate_content: "true",
  });
  const marked = found.filter(({ id }) => isWanted(ctx, id));
  const open = ctx.db
    .prepare("SELECT doc_id FROM jobs WHERE stage='ocr' AND state<>'done' LIMIT 1000")
    .all() as { doc_id: number }[];
  const known = new Set(marked.map(({ id }) => id));
  const others = open.map(({ doc_id }) => doc_id).filter((id) => !known.has(id));
  return [...marked, ...(await ctx.paperless.listByIds(others))];
}
/** Schedules the next attempt for a document without text. */
function scheduleNext(ctx: Context, docId: number, reason: string) {
  const known = jobOf(ctx, docId);
  // An attempt is still running, or someone just asked for one.
  if (known?.state === "queued") return;
  if (known?.state === "running" && (known.lease_expires_at ?? "") > now()) return;
  const isOpen = known !== undefined && known.state !== "done";
  const started = isOpen ? known.next_attempt_at : null;
  // Nothing has been tried yet, so there is nothing to wait for.
  const first = reason === NOT_REQUESTED && !isOpen;
  updateJob(ctx.db, enqueue(ctx.db, docId, "ocr", keyOf(docId), ctx.configHash).id, {
    state: first ? "queued" : "retry_wait",
    last_error: first ? null : reason,
    lease_expires_at: null,
    next_attempt_at: first ? null : (started ?? later(HOUR)),
  });
}
/** The text has arrived, or the document is gone. Wakes the job that waits for it. */
function release(ctx: Context, job: Job) {
  const times = parseJson<OcrTimes>(job.response_json, {});
  updateJob(ctx.db, job.id, {
    state: "done",
    last_error: null,
    lease_expires_at: null,
    response_json: json({ ...times, read: now() }),
  });
  saveText(ctx, job.doc_id);
  ctx.db
    .prepare(
      "UPDATE jobs SET next_attempt_at=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state='retry_wait'",
    )
    .run(now(), job.doc_id);
}
async function reprocess(ctx: Context, job: Job) {
  updateJob(ctx.db, job.id, {
    state: "running",
    attempts: job.attempts + 1,
    response_json: json({ asked: now() } satisfies OcrTimes),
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
const isDue = ({ state, next_attempt_at }: Job) =>
  state === "queued" || (state === "retry_wait" && (next_attempt_at ?? "") <= now());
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
  for (const doc of waiting.values())
    try {
      await queue(ctx, doc, wanted.has(doc.id));
    } catch (error) {
      // One document that cannot be changed must not hold up the others.
      if (error instanceof NetworkError) throw error;
      console.error("Could not finish a document without text; will retry");
    }
  const jobs = ctx.db
    .prepare("SELECT * FROM jobs WHERE stage='ocr' AND state<>'done' ORDER BY next_attempt_at")
    .all() as Job[];
  for (const job of jobs) if (!waiting.has(job.doc_id)) release(ctx, job);
  const due = jobs.filter((job) => waiting.has(job.doc_id) && isDue(job));
  for (const job of due.slice(0, PER_TICK)) await reprocess(ctx, job);
}
