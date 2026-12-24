import { type Change, enqueue, getJob, type Job, recordChange, updateJob } from "../db/store.js";
import type { PaperlessDocument } from "../paperless/client.js";
import { applyChanges } from "../pipeline/apply.js";
import type { Context } from "../pipeline/context.js";
import { id, json, now } from "../util.js";
import { type LinkPair, matchLinks } from "./match.js";

export interface LinkReport {
  documents: number;
  linked: number;
  held: number;
  tooCommon: number;
}
const DAY = 86_400_000;
const linkIds = (doc: PaperlessDocument, fieldId: number) => {
  const value = doc.custom_fields.find((entry) => entry.field === fieldId)?.value;
  return Array.isArray(value) ? (value as number[]) : [];
};

/** Adds missing document links. It never removes one and never repeats a past decision. */
export async function linkDocuments(ctx: Context, dryRun = false): Promise<LinkReport> {
  const report: LinkReport = { documents: 0, linked: 0, held: 0, tooCommon: 0 };
  const catalog = await ctx.paperless.catalog();
  const fieldId = (name: string, type?: string) => {
    const field = catalog.custom_fields.find((entry) => entry.name === name);
    if (!field) throw new Error(`Custom field not found: ${name}`);
    if (type && field.data_type !== type) throw new Error(`${name} is not a ${type} field`);
    return field.id;
  };
  const rules = Object.entries(ctx.config.documentLinks.fields).map(([name, rule]) => ({
    name,
    rule,
    linkField: fieldId(name, "documentlink"),
    matchFields: rule.matchFields.map((field) => fieldId(field)),
  }));
  const requested = catalog.tags.find((tag) => tag.name === ctx.config.tags.requested)?.id;
  const review = catalog.tags.find((tag) => tag.name === ctx.config.tags.review);
  const documents = await ctx.paperless.listDocuments();
  report.documents = documents.length;
  const byId = new Map(documents.map((doc) => [doc.id, doc]));
  // The metadata worker owns these documents right now. The next run picks them up.
  const busy = new Set(
    (
      ctx.db
        .prepare(
          "SELECT DISTINCT doc_id FROM jobs WHERE stage='metadata' AND state IN ('queued','running','retry_wait')",
        )
        .all() as { doc_id: number }[]
    ).map((row) => row.doc_id),
  );
  for (const doc of documents)
    if (requested !== undefined && doc.tags.includes(requested)) busy.add(doc.id);
  const decided = ctx.db.prepare(
    "SELECT 1 FROM changes WHERE (doc_id=? AND field_name=?) OR (doc_id=? AND field_name=?)",
  );
  const heldDocuments = new Set<number>();
  if (!dryRun) report.linked += await resumeLinks(ctx, byId, busy);
  for (const { name, rule, linkField, matchFields } of rules) {
    const matches = await matchLinks(documents, matchFields, rule);
    report.tooCommon += matches.tooCommon;
    const pending = new Map<number, LinkPair[]>();
    for (const pair of matches.pairs) {
      const doc = byId.get(pair.doc);
      const target = byId.get(pair.target);
      if (!doc || !target || busy.has(doc.id) || busy.has(target.id)) continue;
      if (
        linkIds(doc, linkField).includes(target.id) ||
        linkIds(target, linkField).includes(doc.id)
      )
        continue;
      const field = (other: number) => `link:${name}:${other}`;
      // Covers rejected links and links that someone removed after this job had added them.
      if (decided.get(doc.id, field(target.id), target.id, field(doc.id))) continue;
      if (dryRun) report[pair.certain ? "linked" : "held"]++;
      else pending.set(doc.id, [...(pending.get(doc.id) ?? []), pair]);
    }
    // One document at a time, so an outage leaves the others for the next run.
    for (const [docId, pairs] of pending) {
      const accepted: Change[] = [];
      for (const pair of pairs) {
        const changeId = recordChange(ctx.db, {
          docId,
          field: `link:${name}:${pair.target}`,
          original: false,
          proposed: true,
          evidence: pair.quote,
          confidence: pair.certain ? 1 : 0,
          checks: {
            customFieldId: linkField,
            linkTarget: pair.target,
            displayValue: `${byId.get(pair.target)?.title || "Document"} (No. ${pair.target})`,
            grounded: true,
            candidatePassed: pair.certain,
            reason: pair.certain
              ? `Same correspondent and number ${pair.identifier}`
              : `Same number ${pair.identifier}, but not the same known correspondent`,
          },
        });
        if (pair.certain)
          accepted.push(ctx.db.prepare("SELECT * FROM changes WHERE id=?").get(changeId) as Change);
      }
      const { applied } = accepted.length
        ? await applyChanges(ctx, docId, accepted)
        : { applied: 0 };
      report.linked += applied;
      report.held += pairs.length - applied;
      if (applied < pairs.length) heldDocuments.add(docId);
    }
  }
  if (heldDocuments.size) {
    const tag = review ?? (await ctx.paperless.createEntity("tag", ctx.config.tags.review));
    // Add only. A request tag set in the meantime must survive this job.
    for (const docId of heldDocuments) await ctx.paperless.modifyTags(docId, [tag.id], []);
  }
  return report;
}

/** Finishes certain links that a failed run had recorded but not confirmed. */
async function resumeLinks(
  ctx: Context,
  byId: Map<number, PaperlessDocument>,
  busy: Set<number>,
): Promise<number> {
  const unfinished = new Map<number, Change[]>();
  for (const change of ctx.db
    .prepare(
      "SELECT * FROM changes WHERE field_name LIKE 'link:%' AND status IN ('staged','failed') AND json_extract(check_results_json,'$.candidatePassed')=1 ORDER BY rowid",
    )
    .all() as Change[]) {
    const docId = Number(change.doc_id);
    const target = Number(change.field_name.split(":").at(-1));
    if (!byId.has(docId) || !byId.has(target) || busy.has(docId) || busy.has(target)) continue;
    unfinished.set(docId, [...(unfinished.get(docId) ?? []), change]);
  }
  let linked = 0;
  for (const [docId, changes] of unfinished)
    linked += (await applyChanges(ctx, docId, changes)).applied;
  return linked;
}

/** Runs on its own timer. Metadata processing neither waits for it nor fails with it. */
export class LinkJob {
  private stopped = false;
  private running?: Promise<void>;
  private wake?: () => void;
  constructor(
    readonly ctx: Context,
    private readonly checkMs = 60_000,
  ) {}
  /** Returns the job to run now, or undefined while nothing is due. */
  private due(): Job | undefined {
    const last = this.ctx.db
      .prepare("SELECT * FROM jobs WHERE stage='links' ORDER BY created_at DESC,rowid DESC LIMIT 1")
      .get() as Job | undefined;
    if (last?.state === "queued") return last;
    if (last?.state === "running") {
      if ((last.lease_expires_at ?? "") > now()) return;
      updateJob(this.ctx.db, last.id, {
        state: "failed",
        lease_owner: null,
        lease_expires_at: null,
        last_error: "The link run was interrupted",
      });
      return;
    }
    if (last) {
      // A failed run is repeated the next day, not only after the full interval.
      const wait = last.state === "failed" ? DAY : this.ctx.config.documentLinks.intervalDays * DAY;
      if (Date.parse(last.created_at) + wait > Date.now()) return;
    }
    return enqueue(this.ctx.db, 0, "links", `links:${id()}`, this.ctx.configHash);
  }
  async tick() {
    const job = this.due();
    if (job) await this.run(job);
  }
  /** Runs immediately, for the command line. */
  async runNow() {
    const active = this.ctx.db
      .prepare("SELECT 1 FROM jobs WHERE stage='links' AND state='running' AND lease_expires_at>?")
      .get(now());
    if (active) throw new Error("A link run is already active");
    return this.run(enqueue(this.ctx.db, 0, "links", `links:${id()}`, this.ctx.configHash));
  }
  private async run(job: Job): Promise<Job | undefined> {
    const lease = () =>
      new Date(Date.now() + this.ctx.config.polling.leaseDurationMs).toISOString();
    updateJob(this.ctx.db, job.id, {
      state: "running",
      attempts: job.attempts + 1,
      last_error: null,
      lease_owner: "links",
      lease_expires_at: lease(),
    });
    const heartbeat = setInterval(
      () => updateJob(this.ctx.db, job.id, { lease_expires_at: lease() }),
      Math.max(250, this.ctx.config.polling.leaseDurationMs / 3),
    );
    const finish = (fields: Partial<Omit<Job, "id">>) =>
      updateJob(this.ctx.db, job.id, { ...fields, lease_owner: null, lease_expires_at: null });
    try {
      finish({ state: "done", response_json: json(await linkDocuments(this.ctx)) });
    } catch (error) {
      finish({
        state: "failed",
        last_error: error instanceof Error ? error.message : "The link run failed",
      });
    } finally {
      clearInterval(heartbeat);
    }
    return getJob(this.ctx.db, job.id);
  }
  start() {
    this.running = (async () => {
      while (!this.stopped) {
        try {
          await this.tick();
        } catch {
          console.error("Link run could not start; will retry");
        }
        if (!this.stopped)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.checkMs);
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
