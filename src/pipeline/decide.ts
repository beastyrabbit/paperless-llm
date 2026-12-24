import type { Catalog, Entity, PaperlessDocument } from "../paperless/client.js";
import type { Decision, DecisionQuestion } from "../providers/decisions.js";
import type { Candidate, Context } from "./context.js";
import { customFields, describe } from "./fields.js";
import { normalize, options } from "./shortlist.js";

export const NONE = "__NONE_FITS__";
export const UNCLEAR = "__UNCLEAR__";
export type NamedKind = "document_type" | "correspondent";
/** A choice that no existing entry has settled. */
export interface OpenChoice {
  kind: NamedKind;
  /** What the decision model would have picked, although it was not sure. */
  guess?: number;
}
export interface Decisions {
  readable: boolean;
  fields: Candidate[];
  open: OpenChoice[];
  /** Every field a question was asked about. */
  asked: string[];
  /** The type that decided which custom fields were asked about. */
  type?: string;
}
interface Question {
  field: string;
  question: DecisionQuestion;
  /** Turns the answer into a candidate, or reports that nothing existing fits. */
  read(answer?: Decision): Candidate | OpenChoice | undefined;
}
const isOpen = (result: Candidate | OpenChoice): result is OpenChoice => "kind" in result;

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
const label = ({ id, name }: Entity) => ({ id, label: name });

export function isOwner(ctx: Context, name: string) {
  const wanted = normalize(name);
  return ctx.config.owner.names.some((owner) => normalize(owner) === wanted);
}
function senderQuestion(owners: string[]) {
  const recipient = owners.length ? ` The recipient is usually ${owners.join(" or ")}.` : "";
  return `Who issued or sent this document? Pick the sender, for example the company in the letterhead. The recipient is never the answer.${recipient} Prefer the unclear option over guessing.`;
}
function namedQuestion(ctx: Context, doc: PaperlessDocument, kind: NamedKind, entities: Entity[]) {
  const instructions =
    kind === "document_type"
      ? "What type of document is this? Prefer the unclear option over guessing."
      : senderQuestion(ctx.config.owner.names);
  const threshold =
    ctx.config.decision.thresholds[kind === "document_type" ? "documentType" : "correspondent"];
  return {
    field: kind,
    question: choice(instructions, options(doc.content, entities).map(label)),
    read(answer?: Decision): Candidate | OpenChoice | undefined {
      const entity = entities.find(({ id }) => String(id) === answer?.value);
      const passed = Boolean(entity && answer && answer.confidence >= threshold);
      // A value Paperless already has stays, unless the model is sure of another one.
      if (!passed) return doc[kind] === null ? { kind, guess: entity?.id } : undefined;
      return {
        field: kind,
        value: entity?.id,
        passed,
        confidence: answer?.confidence,
        checks: { displayValue: entity?.name, threshold },
      };
    },
  };
}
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
      return (
        answer &&
        entry && {
          field,
          value: entry.id,
          passed: answer.confidence >= threshold,
          confidence: answer.confidence,
          checks: { ...checks, displayValue: entry.label, threshold },
        }
      );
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
        passed: true,
        confidence: answer.confidence,
        checks: { ...checks, threshold },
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
    const text = describe(ctx.config, entity.name);
    if (entity.data_type === "boolean")
      return [yesNoQuestion(field, `${text}: does this hold for the document?`, threshold, checks)];
    const entries = entity.extra_data?.select_options ?? [];
    if (entity.data_type !== "select" || !entries.length) return [];
    const offered = options(
      doc.content,
      entries.map((option, id) => ({ id, name: option.label })),
    ).map(({ id }) => entries[id] as (typeof entries)[number]);
    return [closedQuestion(field, `${text}: which option applies?`, offered, threshold, checks)];
  });
}
/** Asks once for everything that is a choice among existing values. */
export async function decide(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
): Promise<Decisions> {
  const type = catalog.document_types.find(({ id }) => id === doc.document_type);
  const questions: Question[] = [
    // A type that is already set decides which fields apply. It is not questioned again.
    ...(type ? [] : [namedQuestion(ctx, doc, "document_type", catalog.document_types)]),
    namedQuestion(
      ctx,
      doc,
      "correspondent",
      catalog.correspondents.filter(({ name }) => !isOwner(ctx, name)),
    ),
    ...tagQuestions(ctx, doc, catalog),
    ...customQuestions(ctx, doc, catalog, type?.name),
  ];
  if (catalog.storage_paths.length && doc.storage_path === null)
    questions.push(
      closedQuestion(
        "storage_path",
        "Which storage path does this document belong in?",
        catalog.storage_paths
          .slice(0, 253)
          .map(({ id, name, path }) => ({ id, label: `${name} (${path ?? "no path"})` })),
        ctx.config.decision.thresholds.storagePath,
      ),
    );
  const answers = await ctx.decisions.decide(doc.content, {
    readable: {
      type: "noul",
      instructions:
        "Is this text mostly readable, with real words and sentences instead of random characters?",
    },
    ...Object.fromEntries(questions.map(({ question }, index) => [`q${index}`, question])),
  });
  const results = questions.flatMap(({ read }, index) => read(answers[`q${index}`]) ?? []);
  const readable = answers.readable;
  return {
    readable: !(readable?.value === "no" && readable.confidence >= 0.9),
    fields: results.filter((result): result is Candidate => !isOpen(result)),
    open: results.filter(isOpen),
    asked: questions.map(({ field }) => field),
    type: type?.name,
  };
}
/** Choice fields that belong to a document type found after the first request. */
export async function decideTypeFields(
  ctx: Context,
  doc: PaperlessDocument,
  catalog: Catalog,
  type: string,
): Promise<Candidate[]> {
  const limited = (entity: Entity) => ctx.config.fields[entity.name]?.documentTypes?.includes(type);
  const questions = customQuestions(
    ctx,
    doc,
    { ...catalog, custom_fields: catalog.custom_fields.filter(limited) },
    type,
  );
  if (!questions.length) return [];
  const answers = await ctx.decisions.decide(
    doc.content,
    Object.fromEntries(questions.map(({ question }, index) => [`q${index}`, question])),
  );
  return questions.flatMap(
    ({ read }, index) => (read(answers[`q${index}`]) as Candidate | undefined) ?? [],
  );
}
