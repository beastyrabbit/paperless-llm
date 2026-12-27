import { getJob, type Job, updateJob } from "../db/store.js";
import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { empty, equal, json, now, parseJson, sha256 } from "../util.js";
import {
  applyCandidates,
  fieldValue,
  humanOwned,
  isImportDefault,
  rememberValues,
  serviceTags,
} from "./apply.js";
import { isWithdrawn, refreshDocument } from "./archive.js";
import type { Candidate, Context } from "./context.js";
import { type Decisions, decide, decideTypeFields } from "./decide.js";
import {
  type Choice,
  type SenderAnswer,
  settleSender,
  settleType,
  toCandidate,
} from "./entities.js";
import { type Doubt, type Extraction, extract, readAgain } from "./extract.js";
import { customFields } from "./fields.js";
import { type Checked, check, gate } from "./gate.js";
import { hasText } from "./ocrQueue.js";

/** Characters of the text that are kept for the document page. */
const TEXT_START = 700;
/** The steps after the text, in their order. */
export type Step = "choice" | "entities" | "fields" | "write";
/** Finished steps. A retry continues after the last one and pays for nothing twice. */
export interface Progress {
  /** Text and configuration the steps are based on. */
  basis?: string;
  /** What the document page shows of the text. */
  text?: { start: string; characters: number; pages?: number };
  times?: Partial<Record<Step, { start: string; end?: string }>>;
  decisions?: Decisions;
  type?: Choice;
  senderSearch?: SenderAnswer;
  sender?: Choice;
  choicesApplied?: boolean;
  /** Steps that depend on the type. */
  typed?: {
    type?: string;
    choices?: Candidate[];
    extraction?: Extraction;
    checked?: Checked[];
    /** Fields the stronger model had to decide about. */
    doubted?: string[];
    corrected?: Checked[];
  };
}
/** Notes when a step starts and ends, so that the pages can show the running one. */
async function during<T>(progress: Progress, save: () => void, step: Step, work: () => Promise<T>) {
  progress.times ??= {};
  // A retry goes through finished steps without doing anything.
  if (progress.times[step]?.end) return work();
  const time: { start: string; end?: string } = { start: now() };
  progress.times[step] = time;
  save();
  const result = await work();
  time.end = now();
  save();
  return result;
}
export class UnreadableText extends Error {
  constructor() {
    super("The text is not readable. Check the scan in Paperless and request it again.");
  }
}
function withAccounting(ctx: Context, job: Job): Context {
  const account = (provider: string) => (usage: unknown) => {
    const history = parseJson<unknown[]>(getJob(ctx.db, job.id)?.usage_json ?? null, []);
    updateJob(ctx.db, job.id, { usage_json: json([...history, { provider, usage }]) });
  };
  return {
    ...ctx,
    decisions: ctx.decisions.withAccounting(account("decision")),
    llm: ctx.llm.withAccounting(account("llm")),
  };
}
/** Steps 1 and 2: choose among existing values, find the sender, and create what is missing. */
async function choose(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  progress: Progress,
  save: () => void,
) {
  const decisions = await during(progress, save, "choice", async () => {
    progress.decisions ??= await decide(ctx, doc, catalog);
    save();
    if (!progress.decisions.readable) throw new UnreadableText();
    return progress.decisions;
  });
  await during(progress, save, "entities", () =>
    settle(ctx, doc, catalog, progress, decisions, save),
  );
}
async function settle(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  progress: Progress,
  { fields, type }: Decisions,
  save: () => void,
) {
  const settled = (field: string) => humanOwned(ctx, doc, { field });
  if (progress.type === undefined)
    progress.type =
      type && !settled("document_type") ? await settleType(ctx, doc, catalog, type) : null;
  save();
  if (progress.sender === undefined)
    progress.sender = settled("correspondent")
      ? null
      : await settleSender(ctx, doc, catalog, async (find) => {
          progress.senderSearch ??= await find();
          save();
          return progress.senderSearch;
        });
  save();
  const [newType] = await toCandidate(ctx, doc, catalog, "document_type", progress.type);
  const newSender = await toCandidate(ctx, doc, catalog, "correspondent", progress.sender);
  // Somebody may have set another type while the models were working.
  const current = await ctx.paperless.getDocument(doc.id);
  const changed = humanOwned(ctx, current, { field: "document_type" });
  const typeId = (changed ? undefined : newType?.value) ?? current.document_type;
  const typeName =
    (changed ? undefined : newType?.checks?.displayValue) ??
    catalog.document_types.find(({ id }) => id === typeId)?.name;
  // Fields that belonged to the former type only are left out.
  const custom = customFields(ctx.config, catalog, typeName as string | undefined);
  const applies = new Set(custom.map(({ name }) => `custom:${name}`));
  await applyCandidates(ctx, doc.id, [
    ...fields.filter(({ field }) => !field.startsWith("custom:") || applies.has(field)),
    ...(newType ? [newType] : []),
    ...newSender,
  ]);
  progress.choicesApplied = true;
  save();
}
/** Readings that failed a check, or that would replace a value Paperless already has. */
function doubtful(
  ctx: Context,
  doc: PaperlessDocument,
  { readings }: Extraction,
  checked: Checked[],
): Doubt[] {
  return checked.flatMap((candidate) => {
    const reading = readings.find(({ field }) => field.field === candidate.field);
    const current = fieldValue(doc, candidate.field, candidate.checks);
    const same = equal(current, candidate.value);
    if (!reading || same || humanOwned(ctx, doc, candidate)) return [];
    const replaces = !empty(current) && !isImportDefault(doc, candidate.field, current);
    return candidate.passed && !replaces ? [] : [{ reading, current }];
  });
}
/** Step 3: read the remaining fields with the type and the sender as context. */
async function read(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  { type, correspondent }: { type?: string; correspondent?: string },
  progress: Progress,
  save: () => void,
): Promise<Candidate[]> {
  const typed = progress.typed?.type === type && progress.typed ? progress.typed : { type };
  progress.typed = typed;
  // Fields limited to this type could not be asked about before the type was known.
  if (type && type !== progress.decisions?.askedFor)
    typed.choices ??= await decideTypeFields(ctx, doc, catalog, type);
  save();
  typed.extraction ??= await extract(ctx, doc, catalog, {
    type,
    correspondent,
  });
  const { extraction } = typed;
  save();
  typed.checked ??= await gate(ctx, doc, extraction.readings);
  const { checked } = typed;
  save();
  const doubts = doubtful(ctx, doc, extraction, checked);
  typed.doubted = doubts.map(({ reading }) => reading.field.field);
  typed.corrected ??= (await readAgain(ctx, doc, doubts))
    .filter(({ value }) => value !== null && value !== "")
    .map((reading) => check(doc, reading));
  save();
  const title = extraction.title?.trim().slice(0, 128);
  return [
    ...(typed.choices ?? []),
    ...checked.filter(({ field, passed }) => passed && !typed.doubted?.includes(field)),
    ...typed.corrected.filter(({ passed }) => passed),
    ...(title ? [{ field: "title", value: title }] : []),
  ];
}

export async function metadata(base: Context, job: Job) {
  const ctx = withAccounting(base, job);
  let doc = await ctx.paperless.getDocument(job.doc_id);
  const finish = (state: Job["state"], reason: string | null = null) =>
    updateJob(ctx.db, job.id, {
      state,
      last_error: reason,
      lease_owner: null,
      lease_expires_at: null,
    });
  // Before Mistral reads it. What somebody changes while the document waits is theirs.
  rememberValues(ctx, doc, await ctx.paperless.catalog());
  if (!(await hasText(ctx, doc))) {
    // The queue wakes this job when the text is there, unless it has ended it already.
    if (getJob(ctx.db, job.id)?.state !== "running") return;
    updateJob(ctx.db, job.id, { next_attempt_at: new Date(Date.now() + 3_600_000).toISOString() });
    return finish("retry_wait", "Waits for Mistral");
  }
  const basis = sha256(`${ctx.configHash}\n${doc.content}`);
  const saved = parseJson<Progress>(getJob(ctx.db, job.id)?.response_json ?? null, {});
  const progress: Progress = saved.basis === basis ? saved : { basis };
  progress.text = {
    start: doc.content.trim().slice(0, TEXT_START),
    characters: doc.content.length,
    pages: doc.page_count ?? undefined,
  };
  const save = () => updateJob(ctx.db, job.id, { response_json: json(progress) });
  save();
  if (!progress.choicesApplied) {
    const catalog = await ctx.paperless.catalog();
    if (!progress.times?.choice && isWithdrawn(ctx, job)) {
      // Turned off since the job was claimed, and nothing has been sent yet.
      ctx.db.prepare("DELETE FROM jobs WHERE id=?").run(job.id);
      return;
    }
    await choose(ctx, doc, catalog, progress, save);
    doc = await ctx.paperless.getDocument(job.doc_id);
  }
  // Read again, because the type or the sender may be new.
  const catalog = await ctx.paperless.catalog();
  const type = catalog.document_types.find(({ id }) => id === doc.document_type)?.name;
  const correspondent = catalog.correspondents.find(({ id }) => id === doc.correspondent)?.name;
  const values = await during(progress, save, "fields", () =>
    read(ctx, doc, catalog, { type, correspondent }, progress, save),
  );
  await during(progress, save, "write", async () => {
    // Reading takes a while. Somebody may have set another type since then.
    const { document_type } = await ctx.paperless.getDocument(doc.id);
    const current = catalog.document_types.find(({ id }) => id === document_type)?.name;
    const applies = new Set(
      customFields(ctx.config, catalog, current).map(({ name }) => `custom:${name}`),
    );
    await applyCandidates(
      ctx,
      doc.id,
      values.filter(({ field }) => !field.startsWith("custom:") || applies.has(field)),
    );
    refreshDocument(ctx, await ctx.paperless.getDocument(doc.id), type, correspondent);
    await serviceTags(ctx, doc.id, "clean");
  });
  finish("done");
}
