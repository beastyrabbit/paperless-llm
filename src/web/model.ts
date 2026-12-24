import { type Change, getJob, type Job } from "../db/store.js";
import type { LinkReport } from "../links/job.js";
import {
  type ArchiveDocument,
  countStandings,
  lastSync,
  type Standing,
} from "../pipeline/archive.js";
import type { Context } from "../pipeline/context.js";
import { now, parseJson } from "../util.js";

export interface Shell {
  counts: Record<Standing, number>;
  total: number;
  externalUrl: string;
  configHash: string;
  synced?: string;
  unavailable: boolean;
}
export function shellData(ctx: Context, unavailable = false): Shell {
  const counts = countStandings(ctx);
  return {
    counts,
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
    externalUrl:
      ctx.config.paperless.externalUrl ?? ctx.config.paperless.url.replace(/\/api\/?$/, ""),
    configHash: ctx.configHash,
    synced: lastSync(ctx),
    unavailable,
  };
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
  const progress = parseJson<{ typed?: { corrected?: unknown } } & Record<string, unknown>>(
    job?.response_json ?? null,
    {},
  );
  if (progress.typed?.corrected) return 4;
  if (progress.choicesApplied) return 3;
  return progress.decisions ? 2 : 1;
}
export function historyRows(ctx: Context, documents: ArchiveDocument[]): HistoryRow[] {
  const applied = ctx.db.prepare(
    "SELECT * FROM changes WHERE doc_id=? AND status='applied' AND json_extract(check_results_json,'$.found') IS NULL ORDER BY applied_at,rowid",
  );
  return documents.map((doc) => {
    const jobId = doc.job_is_ocr ? doc.ocr_job : doc.metadata_job;
    const job = jobId ? getJob(ctx.db, jobId) : undefined;
    return {
      doc,
      job,
      step: stepOf(job, doc),
      written: latestPerField(applied.all(doc.id) as Change[]),
    };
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
