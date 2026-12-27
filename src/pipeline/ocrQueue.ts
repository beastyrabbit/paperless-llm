import { enqueue, getJob, type Job, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { HttpError, id, json, NetworkError, now, parseJson } from "../util.js";
import { serviceTags } from "./apply.js";
import {
  documentsWithSavedText,
  isAutomatic,
  isAutomaticJob,
  isOld,
  NO_TEXT,
  savedText,
  saveText,
} from "./archive.js";
import type { Context } from "./context.js";
import { NOT_READ, NOT_REQUESTED, ocrState } from "./ocrState.js";

const HOUR = 3_600_000;
/** When Mistral was asked for a document and when its text was there, kept with the job. */
export interface OcrTimes {
  asked?: string;
  read?: string;
}
/** Paperless answers at once and reads the document later. */
const PATIENCE = HOUR / 4;
const PER_TICK = 20;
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
  await ctx.paperless.setText(doc.id, `[OCR pending: ${NOT_READ}]`);
  updateJob(ctx.db, enqueue(ctx.db, doc.id, "ocr", keyOf(doc.id), ctx.configHash).id, {
    state: "queued",
    attempts: 0,
    response_json: null,
    last_error: null,
  });
}
/**
 * True if the text can be used. Otherwise the document is put into the queue, or finished if there
 * is nothing to read.
 */
export async function hasText(ctx: Context, doc: PaperlessDocument): Promise<boolean> {
  if (ocrState(doc.content).state === "ready" && !needsReading(ctx, doc)) return true;
  await queue(ctx, doc);
  return false;
}
async function queue(ctx: Context, doc: PaperlessDocument) {
  const ocr = ocrState(doc.content);
  const givenUp = wasGivenUp(jobOf(ctx, doc.id));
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
  const ended = { lease_expires_at: null, next_attempt_at: null };
  ctx.db.transaction(() => {
    const ocr = enqueue(ctx.db, docId, "ocr", keyOf(docId), ctx.configHash);
    updateJob(ctx.db, ocr.id, { ...ended, state: "done", last_error: NO_TEXT });
    const waiting = ctx.db
      .prepare(`SELECT id FROM jobs WHERE doc_id=? AND ${ACTIVE}`)
      .pluck()
      .all(docId) as string[];
    // Without a job of its own the document would count as one nobody has worked on.
    if (!waiting.length)
      waiting.push(enqueue(ctx.db, docId, "metadata", `text:${id()}`, ctx.configHash).id);
    for (const jobId of waiting) updateJob(ctx.db, jobId, { ...ended, state, last_error: reason });
  })();
  // Last, because from then on the text looks as if it could be used.
  await restoreText(ctx, docId);
}
/** Puts the old text back, unless there is another one by now. Forgets it only when it is there. */
async function restoreText(ctx: Context, docId: number) {
  const text = savedText(ctx, docId);
  const doc = text && (await ctx.paperless.findDocument(docId));
  if (!doc) return;
  if (ocrState(doc.content).state !== "ready") {
    await ctx.paperless.setText(docId, text);
    const { content } = await ctx.paperless.getDocument(docId);
    if (ocrState(content).state !== "ready") throw new Error("Paperless did not store the text");
  }
  saveText(ctx, docId);
}
const ACTIVE = "stage='metadata' AND state IN ('queued','running','retry_wait')";
/** True if nobody works on this document any more, so its old text belongs back into it. */
function isAbandoned(ctx: Context, docId: number) {
  const ocr = jobOf(ctx, docId);
  if (wasGivenUp(ocr)) return true;
  const active = ctx.db.prepare(`SELECT 1 FROM jobs WHERE doc_id=? AND ${ACTIVE}`).get(docId);
  return !active && (!ocr || ocr.state === "done");
}
/** Whether Mistral may be asked now. The switch may have been turned off since the job began. */
function mayAsk(ctx: Context, ocr: Job) {
  const job = ctx.db
    .prepare(`SELECT * FROM jobs WHERE doc_id=? AND ${ACTIVE} ORDER BY rowid DESC LIMIT 1`)
    .get(ocr.doc_id) as Job | undefined;
  return job !== undefined && (ocr.attempts > 0 || isAutomatic(ctx) || !isAutomaticJob(job));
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
  const first = !isOpen && [NOT_READ, NOT_REQUESTED].includes(reason);
  updateJob(ctx.db, enqueue(ctx.db, docId, "ocr", keyOf(docId), ctx.configHash).id, {
    ...(!isOpen && { attempts: 0, response_json: null }),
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
      "UPDATE jobs SET next_attempt_at=NULL,last_error=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state='retry_wait'",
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
    // After a timeout or an error of the server it may have been accepted all the same.
    const refused = error instanceof HttpError && error.status < 500 && error.status !== 408;
    updateJob(ctx.db, job.id, {
      state: "retry_wait",
      lease_expires_at: null,
      // Nothing has reached Mistral then.
      ...(refused && { attempts: job.attempts, response_json: job.response_json }),
    });
    // Paperless itself is down. The others would only wait for the same timeout.
    if (error instanceof NetworkError) throw error;
  }
}
const isDue = ({ state, next_attempt_at }: Job) =>
  state === "queued" || (state === "retry_wait" && (next_attempt_at ?? "") <= now());
/**
 * Keeps documents without text in the queue until Mistral has read them. The plugin in Paperless
 * reads and accounts for them. This only asks again, once an hour, for as long as it takes. Only
 * the metadata job of a document puts it into the queue, so there is always one that waits for it.
 */
export async function tendOcrQueue(ctx: Context) {
  const guarded = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      // One document that cannot be changed must not hold up the others.
      if (error instanceof NetworkError) throw error;
      console.error("Could not finish a document without text; will retry");
    }
  };
  for (const docId of documentsWithSavedText(ctx))
    if (isAbandoned(ctx, docId)) await guarded(() => restoreText(ctx, docId));
  const jobs = ctx.db
    .prepare("SELECT * FROM jobs WHERE stage='ocr' AND state<>'done' ORDER BY next_attempt_at")
    .all() as Job[];
  const documents = await ctx.paperless.listByIds(jobs.map(({ doc_id }) => doc_id));
  const unread = new Set<number>();
  for (const doc of documents) {
    // It may have been withdrawn while the documents were fetched.
    const job = jobOf(ctx, doc.id);
    if (!job || job.state === "done") continue;
    if (ocrState(doc.content).state === "ready") release(ctx, job);
    else {
      unread.add(doc.id);
      await guarded(() => queue(ctx, doc));
    }
  }
  let asked = 0;
  for (const { id: jobId, doc_id } of jobs) {
    const job = getJob(ctx.db, jobId);
    if (asked >= PER_TICK) break;
    if (!job || !unread.has(doc_id) || !isDue(job) || !mayAsk(ctx, job)) continue;
    asked++;
    await reprocess(ctx, job);
  }
}
