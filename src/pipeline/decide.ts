import type { Catalog, Entity, PaperlessDocument } from "../paperless/client.js";
import { type Decision, type DecisionQuestion, MAX_OPTIONS } from "../providers/decisions.js";
import type { Candidate, Context } from "./context.js";
import { customFields, describe } from "./fields.js";

export const NONE = "__NONE_FITS__";
export const UNCLEAR = "__UNCLEAR__";
/** Two options are needed for "none of these" and "unclear". */
const FITTING = MAX_OPTIONS - 2;
export interface Decisions {
  readable: boolean;
  fields: Candidate[];
  /** The document type the model would pick, and whether it is sure enough. */
  type?: { guess?: number; name?: string; confidence?: number; sure: boolean };
  /** The type that decided which custom fields were asked about. */
  askedFor?: string;
}
interface Question {
  field: string;
  question: DecisionQuestion;
  /** Turns the answer into a value to write, if the model is sure enough. */
  read(answer?: Decision): Candidate | undefined;
}

const choice = (
  instructions: string,
  entries: { id: string | number; label: string }[],
): DecisionQuestion => ({
  type: "choice",
  instructions,
  criteria: Object.fromEntries([
    ...entries.map(({ id, label }) => [String(id), label]),
    [NONE, "None of the other options fits"],
    [UNCLEAR, "The text does not say enough to decide"],
  ]),
});
/** A choice among fixed options for which no new option may be invented. */
function closedQuestion(
  field: string,
  instructions: string,
  entries: { id: string | number; label: string }[],
  threshold: number,
  checks: Record<string, unknown> = {},
): Question {
  return {
    field,
    question: choice(instructions, entries),
    read(answer) {
      const entry = entries.find(({ id }) => String(id) === answer?.value);
      if (!answer || !entry || answer.confidence < threshold) return;
      return {
        field,
        value: entry.id,
        confidence: answer.confidence,
        checks: { ...checks, displayValue: entry.label },
      };
    },
  };
}
function yesNoQuestion(
  field: string,
  instructions: string,
  threshold: number,
  checks: Record<string, unknown>,
): Question {
  return {
    field,
    question: { type: "noul", instructions },
    read(answer) {
      // "No" is the normal case for most documents and nothing to write or to review.
      if (answer?.value !== "yes" || answer.confidence < threshold) return;
      return {
        field,
        value: true,
        confidence: answer.confidence,
        checks,
      };
    },
  };
}
function tagQuestions(ctx: Context, doc: PaperlessDocument, catalog: Catalog) {
  const { requested, review, failed, curated, ignore } = ctx.config.tags;
  const skipped = new Set([requested, review, failed, ...ignore]);
  return catalog.tags
    .filter((tag) => !skipped.has(tag.name) && !tag.is_inbox_tag && !doc.tags.includes(tag.id))
    .map((tag): Question => {
      const meaning = curated[tag.name] ? ` It means: ${curated[tag.name]}` : "";
      return yesNoQuestion(
        `tag:${tag.name}`,
        `Does the tag "${tag.name}" clearly apply to this document?${meaning}`,
        ctx.config.decision.thresholds.tag,
        { tagId: tag.id },
      );
    });
}
function customQuestions(ctx: Context, doc: PaperlessDocument, catalog: Catalog, type?: string) {
  const threshold = ctx.config.decision.thresholds.customField;
  return customFields(ctx.config, catalog, type).flatMap((entity): Question[] => {
    const field = `custom:${entity.name}`;
    const checks = { customFieldId: entity.id };
    // A choice that has been made is not questioned.
    if (doc.custom_fields.some(({ field: id, value }) => id === entity.id && value != null))
      return [];
    const text = describe(ctx.config, entity.name);
    if (entity.data_type === "boolean")
      return [yesNoQuestion(field, `${text}: does this hold for the document?`, threshold, checks)];
    const entries = entity.extra_data?.select_options ?? [];
    if (entity.data_type !== "select" || !entries.length || entries.length > FITTING) return [];
    return [closedQuestion(field, `${text}: which option applies?`, entries, threshold, checks)];
  });
}
/** Asks once for everything that is a choice among a manageable number of existing values. */
export async function decide(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
): Promise<Decisions> {
  const types = catalog.document_types;
  const current = types.find(({ id }) => id === doc.document_type)?.name;
  const { thresholds } = ctx.config.decision;
  const questions = [
    ...tagQuestions(ctx, doc, catalog),
    ...customQuestions(ctx, doc, catalog, current),
    ...pathQuestion(ctx, doc, catalog),
  ];
  const asksType = types.length > 0 && types.length <= FITTING;
  const answers = await ctx.decisions.decide(doc.content, {
    readable: {
      type: "noul",
      instructions:
        "Is this text mostly readable, with real words and sentences instead of random characters?",
    },
    ...(asksType && {
      type: choice(
        "What type of document is this? Prefer the unclear option over guessing.",
        types.map(({ id, name }) => ({ id, label: name })),
      ),
    }),
    ...Object.fromEntries(questions.map(({ question }, index) => [`q${index}`, question])),
  });
  const { readable, type } = answers;
  const { id: guess, name } = types.find(({ id }) => String(id) === type?.value) ?? {};
  return {
    readable: !(readable?.value === "no" && readable.confidence >= 0.9),
    fields: questions.flatMap(({ read }, index) => read(answers[`q${index}`]) ?? []),
    type: {
      guess,
      name,
      confidence: type?.confidence,
      sure: guess !== undefined && (type?.confidence ?? 0) >= thresholds.documentType,
    },
    askedFor: current,
  };
}
function pathQuestion(ctx: Context, doc: PaperlessDocument, catalog: Catalog): Question[] {
  const paths = catalog.storage_paths;
  if (!paths.length || paths.length > FITTING || doc.storage_path !== null) return [];
  return [
    closedQuestion(
      "storage_path",
      "Which storage path does this document belong in?",
      paths.map(({ id, name, path }) => ({ id, label: `${name} (${path ?? "no path"})` })),
      ctx.config.decision.thresholds.storagePath,
    ),
  ];
}
/** Choice fields that belong to a document type found after the first request. */
export async function decideTypeFields(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  type: string,
): Promise<Candidate[]> {
  const limited = (entity: Entity) => ctx.config.fields[entity.name]?.documentTypes?.includes(type);
  const custom_fields = catalog.custom_fields.filter(limited);
  const questions = customQuestions(ctx, doc, { ...catalog, custom_fields }, type);
  if (!questions.length) return [];
  const answers = await ctx.decisions.decide(
    doc.content,
    Object.fromEntries(questions.map(({ question }, index) => [`q${index}`, question])),
  );
  return questions.flatMap(({ read }, index) => read(answers[`q${index}`]) ?? []);
}
