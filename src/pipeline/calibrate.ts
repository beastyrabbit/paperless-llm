import type { Catalog, PaperlessDocument } from "../paperless/client.js";
import { fieldValue } from "./apply.js";
import type { Candidate, Context } from "./context.js";
import { decide } from "./decide.js";
import { customFields } from "./fields.js";
import { ocrState } from "./ocrState.js";

interface Row {
  /** Documents where Paperless has a value to compare with. */
  known: number;
  /** Of those, how often the decision was sure enough to be written. */
  sure: number;
  /** Of the sure ones, how often it is the value in Paperless. */
  right: number;
}
const blank = { document_type: null, storage_path: null, tags: [], custom_fields: [] };

function compare(
  rows: Record<string, Row>,
  doc: PaperlessDocument,
  field: string,
  found?: Candidate,
  checks = found?.checks,
) {
  const known = fieldValue(doc, field, checks);
  if (known === null) return;
  rows[field] ??= { known: 0, sure: 0, right: 0 };
  const row = rows[field];
  row.known++;
  if (!found) return;
  row.sure++;
  if (found.value === known) row.right++;
}
/** Tags and choice fields that are set in Paperless and that the model is asked about. */
function assigned(ctx: Context, doc: PaperlessDocument, catalog: Catalog) {
  const { requested, review, failed, ignore } = ctx.config.tags;
  const skipped = [requested, review, failed, ...ignore];
  const tags = catalog.tags.filter(
    ({ id, name, is_inbox_tag }) =>
      doc.tags.includes(id) && !is_inbox_tag && !skipped.includes(name),
  );
  // Fields limited to a type are not asked about, because the model does not see the type.
  const fields = customFields(ctx.config, catalog).filter(
    ({ id, data_type }) =>
      ["select", "boolean"].includes(data_type ?? "") &&
      doc.custom_fields.some(
        ({ field, value }) => field === id && value != null && value !== false,
      ),
  );
  return [
    ...tags.map(({ id, name }) => ({ field: `tag:${name}`, checks: { tagId: id } })),
    ...fields.map(({ id, name }) => ({ field: `custom:${name}`, checks: { customFieldId: id } })),
  ];
}
/** Compares the decision model with the metadata in Paperless. Writes nothing. */
export async function calibrate(ctx: Context) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const counted: Context = {
    ...ctx,
    decisions: ctx.decisions.withAccounting((tokens) => {
      usage.calls++;
      usage.inputTokens += tokens.input_tokens;
      usage.outputTokens += tokens.output_tokens;
    }),
  };
  const catalog = await ctx.paperless.catalog();
  const documents = (await ctx.paperless.listDocuments()).filter(
    ({ content }) => ocrState(content).state === "ready",
  );
  const rows: Record<string, Row> = {};
  for (const doc of documents) {
    const { fields, type } = await decide(counted, { ...doc, ...blank }, catalog);
    compare(
      rows,
      doc,
      "document_type",
      type?.sure ? { field: "document_type", value: type.guess } : undefined,
    );
    const path = "storage_path";
    compare(
      rows,
      doc,
      path,
      fields.find(({ field }) => field === path),
    );
    const choices = fields.filter(({ field }) => /^(tag|custom):/.test(field));
    for (const found of choices) compare(rows, doc, found.field, found);
    // What Paperless has and the model was not sure enough about.
    for (const { field, checks } of assigned(ctx, doc, catalog))
      if (!choices.some((found) => found.field === field))
        compare(rows, doc, field, undefined, checks);
  }
  return {
    documents: documents.length,
    usage,
    fields: Object.fromEntries(
      Object.entries(rows).map(([field, row]) => [
        field,
        { ...row, precision: row.sure ? row.right / row.sure : null },
      ]),
    ),
  };
}
