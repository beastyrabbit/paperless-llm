import { type Change, enqueue, getJob, type Job, recordChange, updateJob } from "../db/store.js";
import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { applyChanges } from "../pipeline/apply.js";
import type { Context } from "../pipeline/context.js";
import { id, json, now } from "../util.js";
import { type LinkPair, type LinkRule, matchLinks } from "./match.js";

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

interface Rule {
  name: string;
  rule: LinkRule;
  linkField: number;
  matchFields: number[];
}
function resolveRules(ctx: Context, catalog: Catalog): Rule[] {
  const fieldId = (name: string, type?: string) => {
    const field = catalog.custom_fields.find((entry) => entry.name === name);
    if (!field) throw new Error(`Custom field not found: ${name}`);
    if (type && field.data_type !== type) throw new Error(`${name} is not a ${type} field`);
    return field.id;
  };
  return Object.entries(ctx.config.documentLinks.fields).map(([name, rule]) => ({
    name,
    rule,
    linkField: fieldId(name, "documentlink"),
    matchFields: rule.matchFields.map((field) => fieldId(field)),
  }));
}
/** The metadata worker owns these documents right now. The next run picks them up. */
function busyDocuments(ctx: Context, documents: PaperlessDocument[], requested?: number) {
  const active = ctx.db
    .prepare(
      "SELECT DISTINCT doc_id FROM jobs WHERE stage='metadata' AND state IN ('queued','running','retry_wait')",
    )
    .all() as { doc_id: number }[];
  const tagged = documents.filter(
    ({ tags }) => requested !== undefined && tags.includes(requested),
  );
  return new Set([...active.map(({ doc_id }) => doc_id), ...tagged.map((doc) => doc.id)]);
}
/** Groups the pairs that are neither linked nor decided yet by the document that gets the link. */
function openPairs(
  ctx: Context,
  { name, linkField }: Rule,
  pairs: LinkPair[],
  free: Map<number, PaperlessDocument>,
) {
  // Covers rejected links and links that someone removed after this job had added them.
  const decided = ctx.db.prepare(
    "SELECT 1 FROM changes WHERE (doc_id=? AND field_name=?) OR (doc_id=? AND field_name=?)",
  );
  const field = (other: number) => `link:${name}:${other}`;
  const isOpen = (pair: LinkPair) => {
    const doc = free.get(pair.doc);
    const target = free.get(pair.target);
    if (!doc || !target) return false;
    const linked =
      linkIds(doc, linkField).includes(target.id) || linkIds(target, linkField).includes(doc.id);
    return !linked && !decided.get(doc.id, field(target.id), target.id, field(doc.id));
  };
  return Map.groupBy(pairs.filter(isOpen), ({ doc }) => doc);
}
function recordLink(ctx: Context, { name, linkField }: Rule, pair: LinkPair, title?: string) {
  const changeId = recordChange(ctx.db, {
    docId: pair.doc,
    field: `link:${name}:${pair.target}`,
    original: false,
    proposed: true,
    evidence: pair.quote,
    confidence: pair.certain ? 1 : 0,
    checks: {
      customFieldId: linkField,
      linkTarget: pair.target,
      identifier: pair.identifier,
      displayValue: `${title || "Document"} (No. ${pair.target})`,
      grounded: true,
      candidatePassed: pair.certain,
      reason: pair.certain
        ? `Same correspondent and number ${pair.identifier}`
        : `Same number ${pair.identifier}, but not the same known correspondent`,
    },
  });
  return ctx.db.prepare("SELECT * FROM changes WHERE id=?").get(changeId) as Change;
}

/** Adds missing document links. It never removes one and never repeats a past decision. */
export async function linkDocuments(ctx: Context, dryRun = false): Promise<LinkReport> {
  const catalog = await ctx.paperless.catalog();
  const rules = resolveRules(ctx, catalog);
  const tagNamed = (name: string) => catalog.tags.find((tag) => tag.name === name);
  const documents = await ctx.paperless.listDocuments();
  const report: LinkReport = { documents: documents.length, linked: 0, held: 0, tooCommon: 0 };
  const busy = busyDocuments(ctx, documents, tagNamed(ctx.config.tags.requested)?.id);
  const free = new Map(documents.filter(({ id }) => !busy.has(id)).map((doc) => [doc.id, doc]));
  const held = new Set<number>();
  if (!dryRun) report.linked += await resumeLinks(ctx, free);
  for (const rule of rules) {
    const matches = await matchLinks(documents, rule.matchFields, rule.rule);
    report.tooCommon += matches.tooCommon;
    // One document at a time, so an outage leaves the others for the next run.
    for (const [docId, pairs] of openPairs(ctx, rule, matches.pairs, free)) {
      const certain = pairs.filter((pair) => pair.certain).length;
      const applied = dryRun ? certain : await writeLinks(ctx, rule, pairs, free);
      report.linked += applied;
      report.held += pairs.length - applied;
      if (applied < pairs.length) held.add(docId);
    }
  }
  if (held.size && !dryRun) {
    const name = ctx.config.tags.review;
    const tag = tagNamed(name) ?? (await ctx.paperless.createEntity("tag", name));
    // Add only. A request tag set in the meantime must survive this job.
    for (const docId of held) await ctx.paperless.modifyTags(docId, [tag.id], []);
  }
  return report;
}
/** Records all pairs of one document, writes the certain ones and returns how many it wrote. */
async function writeLinks(
  ctx: Context,
  rule: Rule,
  pairs: LinkPair[],
  free: Map<number, PaperlessDocument>,
) {
  const changes = pairs.map((pair) => recordLink(ctx, rule, pair, free.get(pair.target)?.title));
  const certain = changes.filter((_, index) => pairs[index]?.certain);
  const [first] = certain;
  return first ? (await applyChanges(ctx, Number(first.doc_id), certain)).applied : 0;
}

/** Finishes certain links that a failed run had recorded but not confirmed. */
async function resumeLinks(ctx: Context, free: Map<number, PaperlessDocument>): Promise<number> {
  const recorded = ctx.db
    .prepare(
      "SELECT * FROM changes WHERE field_name LIKE 'link:%' AND status IN ('staged','failed') AND json_extract(check_results_json,'$.candidatePassed')=1 ORDER BY rowid",
    )
    .all() as Change[];
  const unfinished = Map.groupBy(
    recorded.filter(
      ({ doc_id, field_name }) =>
        free.has(Number(doc_id)) && free.has(Number(field_name.split(":").at(-1))),
    ),
    ({ doc_id }) => Number(doc_id),
  );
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
