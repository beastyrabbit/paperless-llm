import { type Change, getJob, type Job } from "../db/store.js";
import type { LinkReport } from "../links/job.js";
import {
  type ArchiveDocument,
  countHeldBack,
  countStandings,
  findDocuments,
  isAutomatic,
  lastSync,
  type Standing,
} from "../pipeline/archive.js";
import type { Context } from "../pipeline/context.js";
import type { Progress } from "../pipeline/metadata.js";
import type { OcrTimes } from "../pipeline/ocrQueue.js";
import { parseJson } from "../util.js";
import { isToday } from "./text.js";

export interface Shell {
  counts: Record<Standing, number>;
  total: number;
  externalUrl: string;
  configHash: string;
  synced?: string;
  unavailable: boolean;
  automatic: boolean;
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
    automatic: isAutomatic(ctx),
  };
}

/** The five stops of the line, in their order. */
export const steps = [
  {
    key: "text",
    name: "Text",
    service: "Mistral OCR",
    task: "Mistral liest das Dokument.",
  },
  {
    key: "choice",
    name: "Auswahl",
    service: "Auswahlmodell",
    task: "Das Auswahlmodell wählt Tags und vermutet den Typ.",
  },
  {
    key: "entities",
    name: "Typ und Absender",
    service: "Lesemodell, Prüfmodell",
    task: "Das Lesemodell sucht den Absender. Das Prüfmodell entscheidet, ob etwas neu angelegt wird.",
  },
  {
    key: "fields",
    name: "Felder",
    service: "Lesemodell, Prüfmodell",
    task: "Das Lesemodell liest Titel, Datum, Beträge und Nummern. Das Prüfmodell klärt Zweifelsfälle.",
  },
  {
    key: "write",
    name: "Schreiben",
    service: "Paperless",
    task: "Die Werte gehen nach Paperless und werden zurückgelesen.",
  },
] as const;
export type StepKey = (typeof steps)[number]["key"];
/** All stops behind the entrance have been passed. */
export const ARRIVED = steps.length + 1;

export interface StepTime {
  start?: string;
  end?: string;
}
export interface Run {
  doc: ArchiveDocument;
  /** The last run through the steps after the text. */
  job?: Job;
  ocr?: Job;
  progress: Progress;
  times: Partial<Record<StepKey, StepTime>>;
  /** 0 is the entrance, 1 to 5 are the steps, ARRIVED is behind the last one. */
  position: number;
  /** Start of the running step, or of the wait. */
  since?: string;
  /** Why it waits or is stuck, as the technical message. */
  reason?: string;
}
function positionOf(standing: Standing, times: Run["times"], ocr?: Job) {
  if (standing === "fertig") return ARRIVED;
  if (standing === "liest") return 1;
  const started = steps.findLastIndex(({ key }) => key !== "text" && times[key]?.start);
  if (started > 0) return started + (times[steps[started]?.key ?? "text"]?.end ? 2 : 1);
  if (standing === "fehler") return 1;
  // The text has arrived, and the next step has not begun.
  return ocr?.state === "done" && standing === "wartet" ? 2 : 0;
}
export function runOf(ctx: Context, doc: ArchiveDocument): Run {
  const job = doc.metadata_job ? getJob(ctx.db, doc.metadata_job) : undefined;
  const ocr = doc.ocr_job ? getJob(ctx.db, doc.ocr_job) : undefined;
  const progress = parseJson<Progress>(job?.response_json ?? null, {});
  const { asked, read } = parseJson<OcrTimes>(ocr?.response_json ?? null, {});
  const times = { ...progress.times, text: { start: asked, end: read } };
  const last = doc.standing === "fertig" ? ARRIVED : steps.length;
  const position = Math.min(positionOf(doc.standing, times, ocr), last);
  const step = steps[position - 1]?.key;
  const waiting = doc.standing === "wartet";
  const cause = waiting && ocr && ocr.state !== "done" ? ocr : job;
  return {
    doc,
    job,
    ocr,
    progress,
    times,
    position,
    since:
      doc.standing === "laeuft" || doc.standing === "liest"
        ? ((step && times[step]?.start) ?? job?.updated_at)
        : cause?.updated_at,
    reason: cause?.last_error ?? undefined,
  };
}
export const runsOf = (ctx: Context, filter: Parameters<typeof findDocuments>[1]) =>
  findDocuments(ctx, filter).map((doc) => runOf(ctx, doc));
/** Finished steps after the text, from the first start to the last end. */
export function durationOf({ times }: Run) {
  const { choice, write } = times;
  return choice?.start && write?.end ? Date.parse(write.end) - Date.parse(choice.start) : undefined;
}

/** What the service has written into a document: in its last run, and before. */
export function writtenValues(ctx: Context, { doc, job }: Run) {
  const applied = ctx.db
    .prepare(
      "SELECT * FROM changes WHERE doc_id=? AND status='applied' AND json_extract(check_results_json,'$.found') IS NULL ORDER BY applied_at,rowid",
    )
    .all(doc.id) as Change[];
  const latest = [...new Map(applied.map((change) => [change.field_name, change])).values()];
  const isNew = ({ created_at }: Change) => job !== undefined && created_at >= job.created_at;
  return { now: latest.filter(isNew), before: latest.filter((change) => !isNew(change)) };
}
export type Written = ReturnType<typeof writtenValues>;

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
export function finishedToday(ctx: Context) {
  const recent = ctx.db
    .prepare(
      "SELECT max(updated_at) FROM jobs WHERE stage='metadata' AND state='done' AND updated_at>=? GROUP BY doc_id",
    )
    .pluck()
    .all(new Date(Date.now() - 26 * 3_600_000).toISOString()) as string[];
  return recent.filter(isToday).length;
}
/** The reason most documents wait for. */
export function mainTrouble(ctx: Context) {
  return ctx.db
    .prepare(
      `SELECT last_error reason, min(created_at) since, count(*) n FROM jobs
        WHERE state='retry_wait' AND last_error IS NOT NULL
        AND (stage='ocr' OR stage='metadata' AND last_error<>'Waits for Mistral')
        GROUP BY last_error ORDER BY n DESC LIMIT 1`,
    )
    .get() as { reason: string; since: string; n: number } | undefined;
}
/** When Mistral began to fail, as far as the queue shows it. The daily page limit is no failure. */
export const ocrTroubleSince = (ctx: Context) =>
  ctx.db
    .prepare(
      "SELECT min(created_at) FROM jobs WHERE stage='ocr' AND state='retry_wait' AND last_error NOT LIKE '%budget%'",
    )
    .pluck()
    .get() as string | null;

export interface Overview {
  shell: Shell;
  /** Everything between the entrance and the archive. */
  moving: Run[];
  stuck: Run[];
  recent: Run[];
  heldBack: number;
  today: number;
  trouble?: ReturnType<typeof mainTrouble>;
}
/** More sheets than this would not fit on the line. */
const SHOWN = 100;
export function overviewData(ctx: Context, unavailable: boolean): Overview {
  return {
    shell: shellData(ctx, unavailable),
    moving: runsOf(ctx, { standings: ["laeuft", "liest", "wartet"], limit: SHOWN }),
    stuck: runsOf(ctx, { standings: ["fehler"], limit: SHOWN }),
    recent: runsOf(ctx, { standings: ["fertig"], limit: 5 }),
    heldBack: countHeldBack(ctx),
    today: finishedToday(ctx),
    trouble: mainTrouble(ctx),
  };
}
