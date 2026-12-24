import { enqueue, type Job, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { id, NetworkError, now } from "../util.js";
import { settleTags } from "./apply.js";
import type { Context } from "./context.js";
import { ocrState } from "./ocrState.js";

const HOUR = 3_600_000;
/** Paperless answers at once and reads the document later. */
const PATIENCE = HOUR / 4;
const PER_TICK = 20;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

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
/** Ends the work on a document that has no text to read, for example a photo. */
export async function finishWithoutText(ctx: Context, job: Job) {
  await settleTags(ctx, job.doc_id);
  updateJob(ctx.db, job.id, { state: "done", last_error: DISMISSED, next_attempt_at: null });
  // Without a finished job the document would count as one nobody has worked on.
  enqueue(ctx.db, job.doc_id, "metadata", `metadata:${job.doc_id}:${id()}`, ctx.configHash);
  ctx.db
    .prepare(
      "UPDATE jobs SET state='done',last_error=NULL,next_attempt_at=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state IN ('queued','retry_wait')",
    )
    .run(now(), job.doc_id);
}

/** Marks documents a person has finished although they have no text. */
const DISMISSED = "dismissed";
/** `requested` means that someone wants this document processed, even if it was finished before. */
export function recordMissingText(ctx: Context, doc: PaperlessDocument, requested: boolean) {
  const ocr = ocrState(doc.content);
  if (ocr.state === "ready") return;
  const key = `ocr:${doc.id}`;
  const known = ctx.db.prepare("SELECT * FROM jobs WHERE idempotency_key=?").get(key) as
    | Job
    | undefined;
  if (known?.state === "done" && known.last_error === DISMISSED && !requested) return;
  // An attempt is still running, or someone just asked for one.
  if (known?.state === "queued") return;
  if (known?.state === "running" && (known.lease_expires_at ?? "") > now()) return;
  const started = known && known.state !== "done" ? known.next_attempt_at : null;
  const blocked = ocr.state !== "pending";
  updateJob(ctx.db, enqueue(ctx.db, doc.id, "ocr", key, ctx.configHash).id, {
    state: blocked ? "failed" : "retry_wait",
    last_error: ocr.reason,
    lease_expires_at: null,
    next_attempt_at: blocked ? null : (started ?? later(HOUR)),
  });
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
  for (const doc of waiting.values()) recordMissingText(ctx, doc, wanted.has(doc.id));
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
