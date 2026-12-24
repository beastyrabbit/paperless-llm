import { getJob, type Job, updateJob } from "../db/store.js";
import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { json, parseJson, sha256 } from "../util.js";
import { applyCandidates, heldChanges, NAMED, settleTags } from "./apply.js";
import type { Candidate, Context } from "./context.js";
import { type Decisions, decide, decideTypeFields, type NamedKind } from "./decide.js";
import { createdField, type Extraction, extract } from "./extract.js";
import { openFields } from "./fields.js";
import { gate } from "./gate.js";
import { recordMissingText } from "./ocrQueue.js";
import { ocrState } from "./ocrState.js";
import { resolve } from "./resolve.js";

/** Finished steps. A retry continues after the last one and pays for nothing twice. */
interface Progress {
  contentHash?: string;
  decisions?: Decisions;
  resolved?: Candidate[];
  choicesApplied?: boolean;
  extraction?: Extraction;
  read?: Candidate[];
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
    jev: ctx.jev.withAccounting(account("jev")),
    llm: ctx.llm.withAccounting(account("llm")),
  };
}
/** Steps 1 and 2: choose among existing values, then look again where nothing fits. */
async function choose(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  progress: Progress,
  save: () => void,
) {
  progress.decisions ??= await decide(ctx, doc, catalog);
  save();
  const { readable, fields, open, asked } = progress.decisions;
  if (!readable) throw new UnreadableText();
  if (!progress.resolved) {
    const resolved = await resolve(ctx, doc, catalog, open);
    const type = [...fields, ...resolved].find(
      ({ field, passed }) => field === "document_type" && passed,
    );
    const name = catalog.document_types.find(({ id }) => id === type?.value)?.name;
    progress.resolved = name
      ? [...resolved, ...(await decideTypeFields(ctx, doc, catalog, name))]
      : resolved;
    save();
  }
  await applyCandidates(ctx, doc.id, [...fields, ...progress.resolved], asked);
  progress.choicesApplied = true;
  save();
}
/** Step 3: read the remaining fields with the settled type and sender as context. */
async function read(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  progress: Progress,
  save: () => void,
) {
  const type = catalog.document_types.find(({ id }) => id === doc.document_type)?.name;
  const correspondent = catalog.correspondents.find(({ id }) => id === doc.correspondent)?.name;
  progress.extraction ??= await extract(ctx, doc, catalog, { type, correspondent });
  save();
  progress.read ??= await gate(ctx, doc, progress.extraction.readings);
  save();
  const title = progress.extraction.title?.trim().slice(0, 128);
  const titles: Candidate[] = title ? [{ field: "title", value: title, passed: true }] : [];
  await applyCandidates(
    ctx,
    doc.id,
    [...progress.read, ...titles],
    ["title", createdField.field, ...openFields(ctx.config, catalog, type).map((o) => o.field)],
  );
}
/** Type and sender are missing in Paperless and wait for a person. */
const unsettled = (ctx: Context, doc: PaperlessDocument) =>
  heldChanges(ctx, doc.id).some(
    ({ field_name }) => NAMED.includes(field_name as NamedKind) && doc[field_name] === null,
  );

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
  if (ocrState(doc.content).state !== "ready") {
    // The OCR queue asks for the text and wakes this job when it is there.
    recordMissingText(ctx, doc);
    updateJob(ctx.db, job.id, { next_attempt_at: new Date(Date.now() + 3_600_000).toISOString() });
    return finish("retry_wait", "Wartet auf Text");
  }
  const contentHash = sha256(doc.content);
  const saved = parseJson<Progress>(getJob(ctx.db, job.id)?.response_json ?? null, {});
  const progress = saved.contentHash === contentHash ? saved : { contentHash };
  const save = () => updateJob(ctx.db, job.id, { response_json: json(progress) });
  const catalog = await ctx.paperless.catalog();
  if (!progress.choicesApplied) {
    await choose(ctx, doc, catalog, progress, save);
    doc = await ctx.paperless.getDocument(job.doc_id);
  }
  if (unsettled(ctx, doc)) {
    await settleTags(ctx, doc.id);
    return finish("waiting", "Waits for your decision on the type or the sender");
  }
  await read(ctx, doc, catalog, progress, save);
  await settleTags(ctx, doc.id);
  finish("done");
}
