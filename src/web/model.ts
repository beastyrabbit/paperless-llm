import { type Change, getJob, type Job, type Proposal } from "../db/store.js";
import type { LinkReport } from "../links/job.js";
import type { Catalog, Entity, PaperlessDocument } from "../paperless/client.js";
import {
  type ArchiveDocument,
  countStandings,
  lastSync,
  type Standing,
} from "../pipeline/archive.js";
import type { Context } from "../pipeline/context.js";
import { type OpenKind, openKinds } from "../pipeline/fields.js";
import { nearest } from "../pipeline/shortlist.js";
import { now, parseJson } from "../util.js";

/** Documents shown with all their fields at once. The rest is listed by title. */
const DOCUMENTS_IN_FULL = 5;

export interface Shell {
  counts: Record<Standing, number>;
  /** Names, documents and links that need a decision. */
  decisions: number;
  total: number;
  externalUrl: string;
  configHash: string;
  synced?: string;
  unavailable: boolean;
}
const isLink = (change: Change) => change.field_name.startsWith("link:");

export function heldChanges(ctx: Context) {
  return ctx.db
    .prepare("SELECT * FROM changes WHERE status IN ('staged','failed') ORDER BY created_at,rowid")
    .all() as Change[];
}
export function pendingProposals(ctx: Context) {
  return ctx.db
    .prepare(
      "SELECT * FROM proposals WHERE status='pending' AND EXISTS (SELECT 1 FROM changes WHERE proposal_id=proposals.id AND status='staged') ORDER BY created_at",
    )
    .all() as Proposal[];
}
export interface OpenWork {
  proposals: Proposal[];
  /** Held fields by document, without those that wait for a new name. */
  documents: Map<number, Change[]>;
  links: Change[];
  oldest?: string;
}
export function openWork(ctx: Context): OpenWork {
  const proposals = pendingProposals(ctx);
  const pending = new Set(proposals.map(({ id }) => id));
  const held = heldChanges(ctx);
  const documents = new Map<number, Change[]>();
  for (const change of held) {
    if (isLink(change) || pending.has(change.proposal_id ?? "")) continue;
    const docId = Number(change.doc_id);
    documents.set(docId, [...(documents.get(docId) ?? []), change]);
  }
  return { proposals, documents, links: held.filter(isLink), oldest: held[0]?.created_at };
}
export function shellData(ctx: Context, unavailable = false): Shell {
  const counts = countStandings(ctx);
  const { proposals, documents, links } = openWork(ctx);
  return {
    counts,
    decisions: proposals.length + documents.size + links.length,
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
    externalUrl:
      ctx.config.paperless.externalUrl ?? ctx.config.paperless.url.replace(/\/api\/?$/, ""),
    configHash: ctx.configHash,
    synced: lastSync(ctx),
    unavailable,
  };
}

export interface ReviewData {
  shell: Shell;
  work: OpenWork;
  documents: Map<number, PaperlessDocument>;
  titles: Map<number, string>;
  /** Fields already written, by document. */
  written: Map<number, Change[]>;
  waiting: Map<string, Change[]>;
  catalog?: Catalog;
  nearest: Map<string, Entity[]>;
  shown: number[];
}
const rowsByDocument = (ctx: Context, ids: number[], status: Change["status"]) =>
  new Map(
    ids.map((id) => [
      id,
      ctx.db
        .prepare("SELECT * FROM changes WHERE doc_id=? AND status=? ORDER BY applied_at,rowid")
        .all(id, status) as Change[],
    ]),
  );
export const entityList = (catalog: Catalog | undefined, kind: string): Entity[] => {
  if (kind === "document_type") return catalog?.document_types ?? [];
  return kind === "correspondent" ? (catalog?.correspondents ?? []) : [];
};
/** Local rows always, plus texts and names from Paperless while it answers. */
export async function reviewData(ctx: Context): Promise<ReviewData> {
  const work = openWork(ctx);
  const shown = [...work.documents.keys()].slice(0, DOCUMENTS_IN_FULL);
  const waiting = new Map(
    work.proposals.map(({ id }) => [
      id,
      ctx.db
        .prepare("SELECT * FROM changes WHERE proposal_id=? AND status='staged'")
        .all(id) as Change[],
    ]),
  );
  const examples = [...waiting.values()].flatMap(([first]) =>
    first ? [Number(first.doc_id)] : [],
  );
  const linked = work.links
    .slice(0, DOCUMENTS_IN_FULL)
    .flatMap(({ doc_id, field_name }) => [Number(doc_id), Number(field_name.split(":").at(-1))]);
  const wanted = [...new Set([...shown, ...examples, ...linked])];
  const documents = new Map<number, PaperlessDocument>();
  let catalog: Catalog | undefined;
  let unavailable = false;
  if (wanted.length)
    try {
      catalog = await ctx.paperless.catalog();
      const found = await Promise.all(wanted.map((id) => ctx.paperless.findDocument(id)));
      for (const doc of found) if (doc) documents.set(doc.id, doc);
    } catch {
      unavailable = true;
    }
  return {
    shell: shellData(ctx, unavailable),
    work,
    documents,
    titles: titles(ctx),
    written: rowsByDocument(ctx, shown, "applied"),
    waiting,
    catalog,
    nearest: new Map(
      work.proposals.map((proposal) => [
        proposal.id,
        nearest(proposalName(proposal), entityList(catalog, proposal.entity_kind)),
      ]),
    ),
    shown,
  };
}
export const proposalName = (proposal: Proposal) =>
  parseJson<{ name: string }>(proposal.payload_json, { name: "" }).name;
export const titles = (ctx: Context) =>
  new Map(
    (ctx.db.prepare("SELECT id,title FROM documents").all() as { id: number; title: string }[]).map(
      ({ id, title }) => [id, title],
    ),
  );
export function kindOf(catalog: Catalog | undefined, change: Change): OpenKind | undefined {
  const type = catalog?.custom_fields.find(
    ({ name }) => change.field_name === `custom:${name}`,
  )?.data_type;
  return openKinds.find((kind) => kind === type);
}
/** What the value is called in Paperless, if it stands for an entry there. */
export function shownValue(change: Change): unknown {
  const checks = parseJson<{ displayValue?: string }>(change.check_results_json, {});
  return checks.displayValue ?? parseJson<unknown>(change.proposed_value_json, null);
}

export interface HistoryRow {
  doc: ArchiveDocument;
  job?: Job;
  written: Change[];
  /** Number of finished steps out of five. */
  step: number;
}
function stepOf(job: Job | undefined, doc: ArchiveDocument): number {
  if (doc.standing === "text" || doc.job_is_ocr) return 0;
  if (doc.standing === "fertig") return 5;
  const progress = parseJson<{ typed?: { read?: unknown } } & Record<string, unknown>>(
    job?.response_json ?? null,
    {},
  );
  if (doc.standing === "dir") return job?.state === "waiting" ? 2 : 4;
  if (progress.typed?.read) return 4;
  if (progress.choicesApplied) return 3;
  return progress.decisions ? 2 : 1;
}
export function historyRows(ctx: Context, documents: ArchiveDocument[]): HistoryRow[] {
  const written = rowsByDocument(
    ctx,
    documents.map(({ id }) => id),
    "applied",
  );
  return documents.map((doc) => {
    const jobId = doc.job_is_ocr ? doc.ocr_job : doc.metadata_job;
    const job = jobId ? getJob(ctx.db, jobId) : undefined;
    return { doc, job, step: stepOf(job, doc), written: latestPerField(written.get(doc.id) ?? []) };
  });
}
const latestPerField = (changes: Change[]) => [
  ...new Map(changes.map((change) => [change.field_name, change])).values(),
];

export interface LinkRun {
  job: Job;
  report?: LinkReport;
}
export const linkRuns = (ctx: Context, limit: number): LinkRun[] =>
  (
    ctx.db
      .prepare("SELECT * FROM jobs WHERE stage='links' ORDER BY created_at DESC,rowid DESC LIMIT ?")
      .all(limit) as Job[]
  ).map((job) => ({
    job,
    report: parseJson<LinkReport | undefined>(job.response_json, undefined),
  }));
export function runningJobs(ctx: Context) {
  return ctx.db
    .prepare("SELECT * FROM jobs WHERE stage='metadata' AND state='running' LIMIT 1")
    .all() as Job[];
}
export function finishedToday(ctx: Context) {
  const today = now().slice(0, 10);
  const row = ctx.db
    .prepare(
      "SELECT count(DISTINCT doc_id) n FROM jobs WHERE stage='metadata' AND state='done' AND updated_at>=?",
    )
    .get(today) as { n: number };
  return row.n;
}
/** The reason most scans wait for, while the text recognition is not getting anywhere. */
export function ocrTrouble(ctx: Context) {
  return ctx.db
    .prepare(
      "SELECT last_error reason, min(created_at) since, min(next_attempt_at) next, count(*) n FROM jobs WHERE stage='ocr' AND state='retry_wait' GROUP BY last_error ORDER BY n DESC LIMIT 1",
    )
    .get() as { reason: string; since: string; next: string; n: number } | undefined;
}
