import { type Change, recordChange } from "../db/store.js";
import type { Catalog, DocumentPatch, PaperlessDocument } from "../paperless/client.js";
import { equal, json, now, parseJson } from "../util.js";
import type { Candidate, Context } from "./context.js";

type Checks = Record<string, unknown>;
const checksOf = (change: Change) => parseJson<Checks>(change.check_results_json, {});
const proposedOf = (change: Change) => parseJson<unknown>(change.proposed_value_json, null);
const isTag = (field: string) => field.startsWith("tag:");
const isLink = (field: string) => field.startsWith("link:");

const customValue = (doc: PaperlessDocument, id: unknown) =>
  doc.custom_fields.find((entry) => entry.field === id)?.value;
export function fieldValue(doc: PaperlessDocument, field: string, checks: Checks = {}): unknown {
  if (isLink(field)) {
    const links = customValue(doc, checks.customFieldId);
    return Array.isArray(links) && links.includes(checks.linkTarget);
  }
  if (field.startsWith("custom:")) return customValue(doc, checks.customFieldId) ?? null;
  if (isTag(field)) return doc.tags.includes(Number(checks.tagId));
  if (field === "created") return doc.created?.slice(0, 10) ?? null;
  return doc[field] ?? null;
}
/** Removes the request and marks a document that failed. */
export async function serviceTags(ctx: Context, docId: number, result: "failed" | "clean") {
  const { requested, review, failed } = ctx.config.tags;
  const tags = await ctx.paperless.listEntities("tag");
  let mark = tags.find((tag) => tag.name === failed);
  if (result === "failed") mark ??= await ctx.paperless.createEntity("tag", failed);
  const add = result === "failed" && mark ? [mark.id] : [];
  const remove = tags
    .filter((tag) => [requested, review, failed].includes(tag.name) && !add.includes(tag.id))
    .map((tag) => tag.id);
  await ctx.paperless.modifyTags(docId, add, remove);
}

/** Values Paperless fills in by itself during import. */
export function isImportDefault(doc: PaperlessDocument, field: string, current: unknown) {
  if (field === "created") return current === doc.added.slice(0, 10);
  const file = doc.original_file_name ?? "";
  const dot = file.lastIndexOf(".");
  return field === "title" && current === (dot > 0 ? file.slice(0, dot) : file).slice(0, 128);
}
/** The last value the service has seen or written. Entries are found by id, so they can be renamed. */
function lastKnown(ctx: Context, docId: number, field: string, checks: Checks = {}) {
  const key = isTag(field) ? "tagId" : "customFieldId";
  const id = isLink(field) ? null : (checks[key] ?? null);
  return ctx.db
    .prepare(
      `SELECT * FROM changes WHERE doc_id=@docId AND status='applied' AND verified_at IS NOT NULL
        AND field_name NOT LIKE 'link:%'
        AND (json_extract(check_results_json,@path)=@id
          OR field_name=@field AND (@id IS NULL OR json_extract(check_results_json,@path) IS NULL))
        ORDER BY applied_at DESC, rowid DESC LIMIT 1`,
    )
    .get({ docId, field, id, path: `$.${key}` }) as Change | undefined;
}
/**
 * Remembers what every field holds before the service first works on a document. Any other value
 * that shows up later, and any that disappears, was a person.
 */
export function rememberValues(ctx: Context, doc: PaperlessDocument, catalog: Catalog) {
  const plain = ["title", "created", "document_type", "correspondent", "storage_path"];
  const fields: Pick<Candidate, "field" | "checks">[] = [
    ...plain.map((field) => ({ field })),
    ...catalog.custom_fields
      .filter(({ data_type }) => data_type !== "documentlink")
      .map(({ id, name }) => ({ field: `custom:${name}`, checks: { customFieldId: id } })),
    ...catalog.tags
      .filter(({ id }) => doc.tags.includes(id))
      .map(({ id, name }) => ({ field: `tag:${name}`, checks: { tagId: id } })),
  ];
  ctx.db.transaction(() => {
    for (const { field, checks } of fields) {
      if (lastKnown(ctx, doc.id, field, checks)) continue;
      const value = fieldValue(doc, field, checks);
      const change = { docId: doc.id, field, original: value, proposed: value };
      const changeId = recordChange(ctx.db, { ...change, checks: { ...checks, found: true } });
      ctx.db
        .prepare("UPDATE changes SET status='applied',applied_at=?,verified_at=? WHERE id=?")
        .run(now(), now(), changeId);
    }
  })();
}
/**
 * True if someone changed or removed a value after the service had seen or written it. That is
 * the last word. What was there before may be corrected.
 */
export function humanOwned(
  ctx: Context,
  doc: PaperlessDocument,
  { field, checks }: Pick<Candidate, "field" | "checks">,
) {
  const last = lastKnown(ctx, doc.id, field, checks);
  // Fields are asked about by name alone as well, so the ids come from the record.
  return (
    last !== undefined && !equal(fieldValue(doc, field, checks ?? checksOf(last)), proposedOf(last))
  );
}

function addCustomValue(
  patch: DocumentPatch,
  doc: PaperlessDocument,
  field: string,
  value: unknown,
  checks: Checks,
) {
  const fieldId = Number(checks.customFieldId);
  if (!Number.isSafeInteger(fieldId) || fieldId <= 0) throw new Error("Missing custom field ID");
  patch.custom_fields ??= doc.custom_fields.map((entry) => ({ ...entry }));
  const previous = patch.custom_fields.find((entry) => entry.field === fieldId);
  // Paperless adds the link back from the target document by itself.
  const links = Array.isArray(previous?.value) ? previous.value : [];
  const next = isLink(field) ? [...links, checks.linkTarget] : value;
  if (previous) previous.value = next;
  else patch.custom_fields.push({ field: fieldId, value: next });
}
function addToPatch(patch: DocumentPatch, doc: PaperlessDocument, change: Change) {
  const field = change.field_name;
  const value = proposedOf(change);
  if (field.startsWith("custom:") || isLink(field))
    addCustomValue(patch, doc, field, value, checksOf(change));
  else if (field === "title" || field === "created") patch[field] = value as string;
  else if (field === "correspondent" || field === "document_type" || field === "storage_path")
    patch[field] = value as number;
  else throw new Error(`Unsupported document field: ${field}`);
}
/** Writes recorded changes and reads them back. Returns how many Paperless has now. */
export function applyChanges(ctx: Context, docId: number, changes: Change[]) {
  return ctx.paperless.exclusive(() => writeChanges(ctx, docId, changes));
}
async function writeChanges(ctx: Context, docId: number, changes: Change[]) {
  const doc = await ctx.paperless.getDocument(docId);
  const current = (change: Change) => fieldValue(doc, change.field_name, checksOf(change));
  // Someone may have changed the value since it was read.
  const untouched = (change: Change) =>
    equal(current(change), parseJson(change.original_value_json, null)) ||
    equal(current(change), proposedOf(change));
  const accepted = changes.filter(untouched);
  const missing = accepted.filter((change) => !equal(current(change), proposedOf(change)));
  const patch: DocumentPatch = {};
  for (const change of missing) if (!isTag(change.field_name)) addToPatch(patch, doc, change);
  const tags = missing.filter(({ field_name }) => isTag(field_name));
  if (Object.keys(patch).length) await ctx.paperless.patchDocument(docId, patch);
  if (tags.length)
    await ctx.paperless.modifyTags(
      docId,
      tags.map((change) => Number(checksOf(change).tagId)),
      [],
    );
  const verified = await ctx.paperless.getDocument(docId);
  const stored = (change: Change) =>
    equal(fieldValue(verified, change.field_name, checksOf(change)), proposedOf(change));
  const finish = ctx.db.prepare(
    "UPDATE changes SET status=?,applied_at=?,verified_at=? WHERE id=?",
  );
  ctx.db.transaction(() => {
    for (const change of changes) {
      if (!accepted.includes(change)) finish.run("rejected", null, null, change.id);
      else if (stored(change)) finish.run("applied", now(), now(), change.id);
      else finish.run("failed", now(), null, change.id);
    }
  })();
  const lost = accepted.filter((change) => !stored(change)).map(({ field_name }) => field_name);
  if (lost.length) throw new Error(`Paperless did not store ${lost.join(", ")}`);
  return accepted.length;
}

/**
 * Paperless may have stored a value although its answer was lost. Without this, the retry would
 * find the value in place and later runs would take it for a human edit.
 */
function confirmLandedWrite(ctx: Context, docId: number, { field, value }: Candidate) {
  const time = now();
  ctx.db
    .prepare(
      "UPDATE changes SET status='applied',applied_at=?,verified_at=? WHERE doc_id=? AND field_name=? AND proposed_value_json=? AND status IN ('staged','failed')",
    )
    .run(time, time, docId, field, json(value ?? null));
}
/** Records one value before it is written, so that a crash cannot hide who wrote it. */
function record(ctx: Context, doc: PaperlessDocument, candidate: Candidate): Change | undefined {
  const { field, value, checks } = candidate;
  const original = fieldValue(doc, field, checks);
  if (equal(original, value)) {
    confirmLandedWrite(ctx, doc.id, candidate);
    return;
  }
  if (humanOwned(ctx, doc, candidate)) return;
  ctx.db
    .prepare(
      "UPDATE changes SET status='rejected' WHERE doc_id=? AND field_name=? AND status='staged'",
    )
    .run(doc.id, field);
  const changeId = recordChange(ctx.db, {
    docId: doc.id,
    field,
    original,
    proposed: value,
    evidence: candidate.evidenceQuote,
    confidence: candidate.confidence,
    checks,
  });
  return ctx.db.prepare("SELECT * FROM changes WHERE id=?").get(changeId) as Change;
}
/** Writes values, except where a person has decided otherwise. */
export async function applyCandidates(ctx: Context, docId: number, candidates: Candidate[]) {
  const doc = await ctx.paperless.getDocument(docId);
  const changes = candidates.flatMap((candidate) => record(ctx, doc, candidate) ?? []);
  return changes.length ? applyChanges(ctx, docId, changes) : 0;
}
