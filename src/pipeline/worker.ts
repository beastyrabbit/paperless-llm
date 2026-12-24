import { enqueue, getJob, type Job, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { HttpError, id, json, NetworkError, now } from "../util.js";
import { continueWaiting, serviceTags } from "./apply.js";
import { BACKFILL, backfillMayRun, syncArchive } from "./archive.js";
import type { Context } from "./context.js";
import { metadata, UnreadableText } from "./metadata.js";
import { tendOcrQueue, waitingForText } from "./ocrQueue.js";
import { ocrState } from "./ocrState.js";

const MAX_WAIT_MS = 3_600_000;
/** Unusable answers before a document fails. Unreachable providers do not count. */
const MAX_FAILURES = 3;

export function recoverLeases(ctx: Context) {
  ctx.db
    .prepare(
      "UPDATE jobs SET state='retry_wait',lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE stage='metadata' AND state='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)",
    )
    .run(now(), now());
}
/** Takes the oldest job. Old documents come last, and only while few of them wait for a person. */
export function claim(ctx: Context, owner: string): Job | undefined {
  return ctx.db
    .transaction(() => {
      const old = `idempotency_key LIKE '${BACKFILL}%'`;
      const allowed = backfillMayRun(ctx) ? "" : `AND NOT ${old}`;
      const job = ctx.db
        .prepare(
          `SELECT * FROM jobs WHERE stage='metadata' AND state IN ('queued','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=?) ${allowed} ORDER BY ${old},created_at LIMIT 1`,
        )
        .get(now()) as Job | undefined;
      if (!job) return;
      const expiry = new Date(Date.now() + ctx.config.polling.leaseDurationMs).toISOString();
      updateJob(ctx.db, job.id, {
        state: "running",
        attempts: job.attempts + 1,
        lease_owner: owner,
        lease_expires_at: expiry,
      });
      return getJob(ctx.db, job.id);
    })
    .immediate();
}
export function retryJob(ctx: Context, jobId: string) {
  const job = getJob(ctx.db, jobId);
  if (!job || !["failed", "retry_wait"].includes(job.state))
    throw new Error("Job is not retryable");
  updateJob(ctx.db, jobId, {
    state: "queued",
    attempts: 0,
    failures: 0,
    tag_left: 0,
    lease_owner: null,
    lease_expires_at: null,
    next_attempt_at: null,
    last_error: null,
  });
}
const isOutage = (error: unknown) =>
  error instanceof NetworkError ||
  (error instanceof HttpError && (error.transient || error.account));

export class Worker {
  readonly owner = id();
  private stopped = false;
  private running?: Promise<void>;
  private wake?: () => void;
  constructor(readonly ctx: Context) {}
  async initialize() {
    recoverLeases(this.ctx);
    const competing = await this.ctx.paperless.findCompetingNativeMatchers();
    if (competing.length)
      console.warn(`Competing Paperless native matchers enabled on ${competing.length} entities`);
  }
  private async request(doc: PaperlessDocument) {
    const left = this.ctx.db
      .prepare("SELECT * FROM jobs WHERE doc_id=? AND stage='metadata' AND tag_left=1")
      .get(doc.id) as Job | undefined;
    if (left) return this.markFailed(left);
    const active = this.ctx.db
      .prepare(
        "SELECT * FROM jobs WHERE doc_id=? AND stage='metadata' AND state IN ('queued','running','retry_wait','waiting')",
      )
      .get(doc.id) as Job | undefined;
    if (active && active.state !== "waiting") return;
    // Tagging a waiting document again asks for a fresh start.
    if (active)
      updateJob(this.ctx.db, active.id, {
        state: "failed",
        last_error: "Replaced by a new request",
      });
    enqueue(this.ctx.db, doc.id, "metadata", `metadata:${doc.id}:${id()}`, this.ctx.configHash);
  }
  async discover() {
    await syncArchive(this.ctx);
    const tags = await this.ctx.paperless.listEntities("tag");
    const tag = tags.find(({ name }) => name === this.ctx.config.tags.requested);
    const requested = tag ? await this.ctx.paperless.listDocuments({ tags__id__all: tag.id }) : [];
    // Where the tag is gone by now, the next one is a new request.
    this.ctx.db
      .prepare(
        "UPDATE jobs SET tag_left=0 WHERE tag_left=1 AND doc_id NOT IN (SELECT value FROM json_each(?))",
      )
      .run(json(requested.map(({ id }) => id)));
    const hasText = (doc: PaperlessDocument) => ocrState(doc.content).state === "ready";
    for (const doc of requested) if (hasText(doc)) await this.request(doc);
    await tendOcrQueue(
      this.ctx,
      await waitingForText(this.ctx),
      requested.filter((doc) => !hasText(doc)),
    );
    await this.resumeWaiting();
  }
  /** Notices decisions that were made in Paperless instead of the review. */
  private async resumeWaiting() {
    const waiting = this.ctx.db
      .prepare("SELECT doc_id FROM jobs WHERE stage='metadata' AND state='waiting' LIMIT 500")
      .all() as { doc_id: number }[];
    const documents = await this.ctx.paperless.listByIds(waiting.map(({ doc_id }) => doc_id));
    for (const doc of documents) continueWaiting(this.ctx, doc);
  }
  private extendLease(job: Job) {
    const { leaseDurationMs } = this.ctx.config.polling;
    const extend = this.ctx.db.prepare(
      "UPDATE jobs SET lease_expires_at=? WHERE id=? AND state='running' AND lease_owner=?",
    );
    return setInterval(
      () => extend.run(new Date(Date.now() + leaseDurationMs).toISOString(), job.id, this.owner),
      Math.max(250, leaseDurationMs / 3),
    );
  }
  private async recover(job: Job, error: unknown) {
    const outage = isOutage(error);
    const failures = job.failures + (outage ? 0 : 1);
    const retry = outage || (failures < MAX_FAILURES && !(error instanceof UnreadableText));
    const wait = Math.min(MAX_WAIT_MS, 1000 * 2 ** Math.min(job.attempts, 12));
    updateJob(this.ctx.db, job.id, {
      state: retry ? "retry_wait" : "failed",
      failures,
      lease_owner: null,
      lease_expires_at: null,
      next_attempt_at: retry ? new Date(Date.now() + wait).toISOString() : null,
      last_error: error instanceof Error ? error.message.slice(0, 300) : "Processing failed",
      tag_left: retry ? 0 : 1,
    });
    if (!retry) await this.markFailed(job);
  }
  /** Otherwise the next poll would take the old request tag for a new request and pay again. */
  private async markFailed(job: Job) {
    try {
      await serviceTags(this.ctx, job.doc_id, "failed");
      updateJob(this.ctx.db, job.id, { tag_left: 0 });
    } catch {
      console.error("Could not mark a failed document in Paperless; will retry");
    }
  }
  private async process(job: Job) {
    const heartbeat = this.extendLease(job);
    try {
      await metadata(this.ctx, job);
    } catch (error) {
      await this.recover(job, error);
    } finally {
      clearInterval(heartbeat);
    }
  }
  async tick() {
    recoverLeases(this.ctx);
    await this.discover();
    for (let count = 0; count < this.ctx.config.polling.batchSize && !this.stopped; count++) {
      const job = claim(this.ctx, this.owner);
      if (!job) break;
      await this.process(job);
    }
  }
  start() {
    this.running = this.loop();
    return this.running;
  }
  private async loop() {
    let initialized = false;
    while (!this.stopped) {
      try {
        if (!initialized) await this.initialize();
        initialized = true;
        await this.tick();
      } catch {
        console.error("Polling failed; will retry");
      }
      if (!this.stopped) await this.pause();
    }
  }
  private pause() {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.ctx.config.polling.intervalMs);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  async stop() {
    this.stopped = true;
    this.wake?.();
    await this.running;
  }
}
