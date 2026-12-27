import type { PaperlessDocument } from "../paperless/client.js";
import { fieldValue } from "./apply.js";
import type { Candidate, Context } from "./context.js";
import { decide } from "./decide.js";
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
) {
  const known = fieldValue(doc, field, found?.checks);
  if (known === null) return;
  rows[field] ??= { known: 0, sure: 0, right: 0 };
  const row = rows[field];
  row.known++;
  if (!found) return;
  row.sure++;
  if (found.value === known) row.right++;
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
    for (const found of fields)
      if (/^(tag|custom):/.test(found.field)) compare(rows, doc, found.field, found);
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
