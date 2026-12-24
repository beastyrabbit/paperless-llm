import { enqueue, getJob, type Job, updateJob } from "../db/store.js";
import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { HttpError, id, json, NetworkError, now, parseJson, sha256 } from "../util.js";
import { applyCandidates, serviceTags } from "./apply.js";
import type { Candidate, Context } from "./context.js";
import { gate } from "./gate.js";
import {
  type Classification,
  classify,
  classifyTypeFields,
  templateTitle,
} from "./layer2Classify.js";
import { type ExtractedField, extract } from "./layer3Extract.js";

interface Extraction {
  classification?: Classification;
  extracted?: ExtractedField[];
  checked?: Candidate[];
}
interface MetadataProgress extends Extraction {
  contentHash?: string;
  /** Second and last pass for a document type that only extraction could resolve. */
  late?: Extraction;
  candidates?: Candidate[];
}

export function recoverLeases(ctx: Context) {
  ctx.db
    .prepare(
      "UPDATE jobs SET state='retry_wait',lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE stage='metadata' AND state='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)",
    )
    .run(now(), now());
}
export function claim(ctx: Context, owner: string): Job | undefined {
  return ctx.db
    .transaction(() => {
      const job = ctx.db
        .prepare(
          "SELECT * FROM jobs WHERE stage='metadata' AND state IN ('queued','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at LIMIT 1",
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
  if (getJob(ctx.db, jobId)?.state !== "failed") throw new Error("Job is not retryable");
  updateJob(ctx.db, jobId, {
    state: "queued",
    lease_owner: null,
    lease_expires_at: null,
    next_attempt_at: null,
    last_error: null,
  });
}
async function extractFields(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  layer2: Classification,
  progress: Extraction,
  save: () => void,
): Promise<Candidate[]> {
  const extracted = progress.extracted ?? (await extract(ctx, doc, layer2, catalog));
  progress.extracted = extracted;
  save();
  const checked = progress.checked ?? [];
  for (const field of extracted.slice(checked.length)) {
    checked.push(
      ...(await gate(
        ctx,
        doc.content,
        [field],
        layer2.fields,
        catalog,
        layer2.definitions,
        doc.added,
      )),
    );
    progress.checked = checked;
    save();
  }
  const fields = layer2.fields
    .filter((field) => !checked.some((entry) => entry.field === field.field))
    .concat(checked);
  for (const { name, required } of layer2.definitions)
    if (required && !fields.some((entry) => entry.field === `custom:${name}`))
      fields.push({
        field: `custom:${name}`,
        value: null,
        passed: false,
        confidence: 0,
        checks: {
          reason: "Required field missing",
          typeValid: false,
          customFieldId: catalog.custom_fields.find((entity) => entity.name === name)?.id,
        },
      });
  return fields;
}
export async function metadata(ctx: Context, job: Job) {
  const account = (provider: string) => (usage: unknown) => {
    const history = parseJson<unknown[]>(getJob(ctx.db, job.id)?.usage_json ?? null, []);
    updateJob(ctx.db, job.id, { usage_json: json([...history, { provider, usage }]) });
  };
  ctx = {
    ...ctx,
    jev: ctx.jev.withAccounting(account("jev")),
    llm: ctx.llm.withAccounting(account("llm")),
  };
  const saved = parseJson<MetadataProgress>(getJob(ctx.db, job.id)?.response_json ?? null, {});
  const save = () => updateJob(ctx.db, job.id, { response_json: json(saved) });
  const doc = await ctx.paperless.getDocument(job.doc_id);
  const contentHash = sha256(doc.content);
  if (saved.contentHash && saved.contentHash !== contentHash)
    throw new Error("Document content changed; request a fresh metadata job");
  let fields = saved.candidates;
  if (!fields) {
    saved.contentHash = contentHash;
    const catalog = await ctx.paperless.catalog();
    const layer2 = saved.classification ?? (await classify(ctx, doc, catalog));
    saved.classification = layer2;
    save();
    fields = await extractFields(ctx, doc, catalog, layer2, saved, save);
    const type = fields.find((field) => field.field === "document_type" && field.passed);
    const typeName = catalog.document_types.find((entity) => entity.id === type?.value)?.name;
    if (typeName && typeName !== layer2.documentTypeName && ctx.config.documentTypes[typeName]) {
      const late = saved.late ?? {};
      saved.late = late;
      late.classification ??= await classifyTypeFields(ctx, doc, catalog, typeName);
      save();
      fields = fields.concat(
        await extractFields(ctx, doc, catalog, late.classification, late, save),
      );
    }
    const title = templateTitle(ctx, fields, doc, typeName);
    if (title) fields.push(title);
    saved.candidates = fields;
    save();
  }
  await applyCandidates(ctx, job.doc_id, fields);
  updateJob(ctx.db, job.id, {
    state: "done",
    lease_owner: null,
    lease_expires_at: null,
    last_error: null,
  });
}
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
  async discover() {
    const tags = await this.ctx.paperless.listEntities("tag");
    const request = tags.find((tag) => tag.name === this.ctx.config.tags.requested);
    if (!request) return;
    for (const doc of await this.ctx.paperless.listDocuments({ tags__id__all: request.id })) {
      enqueue(
        this.ctx.db,
        doc.id,
        "metadata",
        "metadata:" +
          doc.id +
          ":" +
          sha256(doc.content) +
          ":" +
          this.ctx.configHash +
          ":" +
          (doc.modified ?? doc.added),
        this.ctx.configHash,
      );
    }
  }
  async tick() {
    recoverLeases(this.ctx);
    // Supersede future retries as well as runnable jobs, without changing request tags.
    this.ctx.db
      .prepare(
        "UPDATE jobs SET state='failed',last_error='Superseded by newer configuration',lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE stage='metadata' AND config_hash!=? AND state IN ('queued','retry_wait')",
      )
      .run(now(), this.ctx.configHash);
    await this.discover();
    for (let count = 0; count < this.ctx.config.polling.batchSize && !this.stopped; count++) {
      const job = claim(this.ctx, this.owner);
      if (!job) break;
      // Extend the lease while an awaited provider request or Paperless task is outstanding.
      const heartbeat = setInterval(
        () =>
          this.ctx.db
            .prepare(
              "UPDATE jobs SET lease_expires_at=? WHERE id=? AND state='running' AND lease_owner=?",
            )
            .run(
              new Date(Date.now() + this.ctx.config.polling.leaseDurationMs).toISOString(),
              job.id,
              this.owner,
            ),
        Math.max(250, this.ctx.config.polling.leaseDurationMs / 3),
      );
      try {
        if (job.config_hash !== this.ctx.configHash) {
          updateJob(this.ctx.db, job.id, {
            state: "failed",
            last_error: "Superseded by newer configuration",
            lease_owner: null,
            lease_expires_at: null,
          });
          continue;
        }
        await metadata(this.ctx, job);
      } catch (error) {
        const retry =
          job.attempts < this.ctx.config.polling.maxAttempts &&
          (error instanceof NetworkError || (error instanceof HttpError && error.transient));
        updateJob(this.ctx.db, job.id, {
          state: retry ? "retry_wait" : "failed",
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: new Date(
            Date.now() + Math.min(3_600_000, 1000 * 2 ** job.attempts),
          ).toISOString(),
          last_error:
            error instanceof HttpError
              ? error.message
              : "Processing failed; inspect state before retry",
        });
        if (!retry) await serviceTags(this.ctx, job.doc_id, "failed");
      } finally {
        clearInterval(heartbeat);
      }
    }
  }
  start() {
    this.running = (async () => {
      await this.initialize();
      while (!this.stopped) {
        try {
          await this.tick();
        } catch {
          console.error("Polling failed; will retry");
        }
        if (!this.stopped)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.ctx.config.polling.intervalMs);
            this.wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
      }
    })();
    return this.running;
  }
  async stop() {
    this.stopped = true;
    this.wake?.();
    await this.running;
  }
}
