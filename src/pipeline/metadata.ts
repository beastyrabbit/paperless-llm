import { getJob, type Job, updateJob } from "../db/store.js";
import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { empty, equal, json, parseJson, sha256 } from "../util.js";
import {
  applyCandidates,
  fieldValue,
  humanOwned,
  isImportDefault,
  rememberValues,
  serviceTags,
} from "./apply.js";
import { refreshDocument } from "./archive.js";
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

/** Finished steps. A retry continues after the last one and pays for nothing twice. */
interface Progress {
  /** Text and configuration the steps are based on. */
  basis?: string;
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
    corrected?: Checked[];
  };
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
  progress.decisions ??= await decide(ctx, doc, catalog);
  save();
  const { readable, fields, type } = progress.decisions;
  if (!readable) throw new UnreadableText();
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
  const typeId = newType?.value ?? doc.document_type;
  const typeName =
    newType?.checks?.displayValue ?? catalog.document_types.find(({ id }) => id === typeId)?.name;
  // Fields that belonged to the former type only are left out.
  const custom = customFields(ctx.config, catalog, typeName as string | undefined);
  const applies = new Set(custom.map(({ name }) => `custom:${name}`));
  await applyCandidates(ctx, doc.id, [
    ...fields.filter(({ field }) => !field.startsWith("custom:") || applies.has(field)),
    ...(newType ? [newType] : []),
    ...(await toCandidate(ctx, doc, catalog, "correspondent", progress.sender)),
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
  progress: Progress,
  save: () => void,
) {
  const type = catalog.document_types.find(({ id }) => id === doc.document_type)?.name;
  const correspondent = catalog.correspondents.find(({ id }) => id === doc.correspondent)?.name;
  const typed = progress.typed?.type === type && progress.typed ? progress.typed : { type };
  progress.typed = typed;
  // Fields limited to this type could not be asked about before the type was known.
  if (type && type !== progress.decisions?.askedFor)
    typed.choices ??= await decideTypeFields(ctx, doc, catalog, type);
  save();
  typed.extraction ??= await extract(ctx, doc, catalog, { type, correspondent });
  save();
  typed.checked ??= await gate(ctx, doc, typed.extraction.readings);
  save();
  const doubts = doubtful(ctx, doc, typed.extraction, typed.checked);
  typed.corrected ??= (await readAgain(ctx, doc, doubts))
    .filter(({ value }) => value !== null && value !== "")
    .map((reading) => check(doc, reading));
  save();
  const doubted = new Set(doubts.map(({ reading }) => reading.field.field));
  const title = typed.extraction.title?.trim().slice(0, 128);
  await applyCandidates(ctx, doc.id, [
    ...(typed.choices ?? []),
    ...typed.checked.filter(({ field, passed }) => passed && !doubted.has(field)),
    ...typed.corrected.filter(({ passed }) => passed),
    ...(title ? [{ field: "title", value: title }] : []),
  ]);
  refreshDocument(ctx, await ctx.paperless.getDocument(doc.id), type, correspondent);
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
  if (!(await hasText(ctx, doc))) {
    // The queue wakes this job when the text is there, unless it has ended it already.
    if (getJob(ctx.db, job.id)?.state !== "running") return;
    updateJob(ctx.db, job.id, { next_attempt_at: new Date(Date.now() + 3_600_000).toISOString() });
    return finish("retry_wait", "Waits for Mistral");
  }
  const basis = sha256(`${ctx.configHash}\n${doc.content}`);
  const saved = parseJson<Progress>(getJob(ctx.db, job.id)?.response_json ?? null, {});
  const progress = saved.basis === basis ? saved : { basis };
  const save = () => updateJob(ctx.db, job.id, { response_json: json(progress) });
  if (!progress.choicesApplied) {
    const catalog = await ctx.paperless.catalog();
    rememberValues(ctx, doc, catalog);
    await choose(ctx, doc, catalog, progress, save);
    doc = await ctx.paperless.getDocument(job.doc_id);
  }
  // Read again, because the type or the sender may be new.
  await read(ctx, doc, await ctx.paperless.catalog(), progress, save);
  await serviceTags(ctx, doc.id, "clean");
  finish("done");
}
