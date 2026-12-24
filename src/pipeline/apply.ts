import { type Change, type Proposal, propose, recordChange } from "../db/store.js";
import type { DocumentPatch, PaperlessDocument } from "../paperless/client.js";
import { empty, equal, HttpError, json, now, parseJson } from "../util.js";
import { forgetIfDeleted } from "./archive.js";
import type { Candidate, Context } from "./context.js";
import type { NamedKind } from "./decide.js";
import { normalize, proposalKey } from "./shortlist.js";

type Checks = Record<string, unknown>;
const checksOf = (change: Change) => parseJson<Checks>(change.check_results_json, {});
const proposedOf = (change: Change) => parseJson<unknown>(change.proposed_value_json, null);
const isTag = (field: string) => field.startsWith("tag:");
const isLink = (field: string) => field.startsWith("link:");
export const NAMED: NamedKind[] = ["document_type", "correspondent"];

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
export async function serviceTags(
  ctx: Context,
  docId: number,
  result: "review" | "failed" | "clean",
) {
  const tags = await ctx.paperless.listEntities("tag");
  const names = [ctx.config.tags.requested, ctx.config.tags.review, ctx.config.tags.failed];
  const desiredName = result === "clean" ? undefined : ctx.config.tags[result];
  let desired = tags.find((tag) => tag.name === desiredName);
  if (desiredName && !desired) desired = await ctx.paperless.createEntity("tag", desiredName);
  const add = desired ? [desired.id] : [];
  const remove = tags
    .filter((tag) => names.includes(tag.name) && tag.id !== desired?.id)
    .map((tag) => tag.id);
  await ctx.paperless.modifyTags(docId, add, remove);
}
export function heldChanges(ctx: Context, docId: number) {
  return ctx.db
    .prepare(
      "SELECT * FROM changes WHERE doc_id=? AND status IN ('staged','failed') ORDER BY created_at,rowid",
    )
    .all(docId) as Change[];
}
/** Shows in Paperless whether the document still needs a decision. */
export const settleTags = (ctx: Context, docId: number) =>
  serviceTags(ctx, docId, heldChanges(ctx, docId).length ? "review" : "clean");

/** Values Paperless fills in by itself during import. They are nobody's decision. */
function isImportDefault(doc: PaperlessDocument, field: string, current: unknown) {
  if (field === "created") return current === doc.added.slice(0, 10);
  const file = doc.original_file_name ?? "";
  const dot = file.lastIndexOf(".");
  return field === "title" && current === (dot > 0 ? file.slice(0, dot) : file).slice(0, 128);
}
export function humanOwned(ctx: Context, doc: PaperlessDocument, field: Candidate) {
  const current = fieldValue(doc, field.field, field.checks);
  const last = ctx.db
    .prepare(
      "SELECT * FROM changes WHERE doc_id=? AND field_name=? AND status='applied' AND verified_at IS NOT NULL ORDER BY applied_at DESC, rowid DESC LIMIT 1",
    )
    .get(doc.id, field.field) as Change | undefined;
  // Tags are compared one by one. A tag that was never set is nobody's decision.
  const unset = empty(current) || (isTag(field.field) && current === false);
  if (!last) return !unset && !isImportDefault(doc, field.field, current);
  // A value someone approved in review is their decision, even though this service wrote it.
  // So is removing a value this service had written.
  return !equal(current, proposedOf(last)) || checksOf(last).approved === true;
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
/** False for a value that Paperless would reject or that means something else than intended. */
function isWritable(change: Change): boolean {
  const field = change.field_name;
  const checks = checksOf(change);
  const value = proposedOf(change);
  if (checks.typeValid === false) return false;
  if (isLink(field)) return value === true && Number.isSafeInteger(checks.linkTarget);
  if (isTag(field)) return typeof value === "boolean" && Number.isSafeInteger(checks.tagId);
  if (field === "title" || field === "created") return typeof value === "string" && value !== "";
  if (field.startsWith("custom:")) return value !== null;
  return Number.isSafeInteger(value) && Number(value) > 0;
}
function mayWrite(ctx: Context, doc: PaperlessDocument, change: Change, explicit: boolean) {
  const checks = checksOf(change);
  if (!isWritable(change) || (!explicit && checks.candidatePassed === false)) return false;
  if (change.proposal_id) {
    const proposal = ctx.db
      .prepare("SELECT status FROM proposals WHERE id=?")
      .get(change.proposal_id) as Pick<Proposal, "status"> | undefined;
    if (proposal?.status !== "approved") return false;
  }
  // Someone may have changed the value since the proposal was made.
  const current = fieldValue(doc, change.field_name, checks);
  return (
    equal(current, parseJson(change.original_value_json, null)) ||
    equal(current, proposedOf(change))
  );
}
export function applyChanges(ctx: Context, docId: number, changes: Change[], explicit = false) {
  return ctx.paperless.exclusive(() => writeChanges(ctx, docId, changes, explicit));
}
async function writeChanges(ctx: Context, docId: number, changes: Change[], explicit: boolean) {
  const doc = await ctx.paperless.getDocument(docId);
  const accepted = changes.filter((change) => mayWrite(ctx, doc, change, explicit));
  const conflicts = changes.filter((change) => !accepted.includes(change)).map(({ id }) => id);
  const missing = accepted.filter(
    (change) => !equal(fieldValue(doc, change.field_name, checksOf(change)), proposedOf(change)),
  );
  const patch: DocumentPatch = {};
  for (const change of missing) if (!isTag(change.field_name)) addToPatch(patch, doc, change);
  const tags = missing.filter((change) => isTag(change.field_name));
  const tagIds = (value: boolean) =>
    tags
      .filter((change) => proposedOf(change) === value)
      .map((change) => Number(checksOf(change).tagId));
  if (Object.keys(patch).length) await ctx.paperless.patchDocument(docId, patch);
  if (tags.length) await ctx.paperless.modifyTags(docId, tagIds(true), tagIds(false));
  const verified = await ctx.paperless.getDocument(docId);
  const finish = ctx.db.prepare(
    "UPDATE changes SET status=?,applied_at=?,verified_at=?,check_results_json=? WHERE id=?",
  );
  ctx.db.transaction(() => {
    for (const change of accepted) {
      const checks = checksOf(change);
      const matches = equal(fieldValue(verified, change.field_name, checks), proposedOf(change));
      if (!matches) conflicts.push(change.id);
      finish.run(
        matches ? "applied" : "failed",
        now(),
        matches ? now() : null,
        json(explicit ? { ...checks, approved: true } : checks),
        change.id,
      );
    }
  })();
  return { applied: changes.length - conflicts.length, conflicts };
}

/**
 * Paperless may have stored a value although its answer was lost. Without this, the retry would
 * find the value in place and later runs would take it for a human edit. Rows that waited for
 * review are left out: there a person may have typed the same value.
 */
function confirmLandedWrite(ctx: Context, docId: number, field: Candidate) {
  const time = now();
  ctx.db
    .prepare(
      "UPDATE changes SET status='applied',applied_at=?,verified_at=? WHERE doc_id=? AND field_name=? AND proposed_value_json=? AND status IN ('staged','failed') AND json_extract(check_results_json,'$.candidatePassed')=1 AND json_extract(check_results_json,'$.humanConflict')=0",
    )
    .run(time, time, docId, field.field, json(field.value ?? null));
}
function stage(ctx: Context, doc: PaperlessDocument, field: Candidate, conflict: boolean): Change {
  const { newEntity } = field;
  const proposal =
    newEntity &&
    propose(
      ctx.db,
      newEntity.kind,
      proposalKey(newEntity.kind as NamedKind, newEntity.name),
      { name: newEntity.name, nearest: field.checks?.nearest },
      undefined,
      { quote: field.evidenceQuote },
    );
  const existing = ctx.db
    .prepare(
      "SELECT * FROM changes WHERE doc_id=? AND field_name=? AND proposed_value_json=? AND status='staged'",
    )
    .get(doc.id, field.field, json(field.value ?? null)) as Change | undefined;
  const original = fieldValue(doc, field.field, field.checks);
  // A page someone has open shows the old original value. Its decision must not apply to the new one.
  const reusable = existing?.original_value_json === json(original) ? existing : undefined;
  const checks = { ...field.checks, candidatePassed: field.passed, humanConflict: conflict };
  if (reusable)
    ctx.db
      .prepare(
        "UPDATE changes SET evidence_quote=?,confidence=?,check_results_json=?,proposal_id=? WHERE id=?",
      )
      .run(
        field.evidenceQuote ?? null,
        field.confidence ?? null,
        json(checks),
        proposal?.id ?? null,
        reusable.id,
      );
  const changeId =
    reusable?.id ??
    recordChange(ctx.db, {
      docId: doc.id,
      field: field.field,
      original,
      proposed: field.value,
      proposalId: proposal?.id,
      evidence: field.evidenceQuote,
      confidence: field.confidence,
      checks,
    });
  return ctx.db.prepare("SELECT * FROM changes WHERE id=?").get(changeId) as Change;
}
/** Records one candidate. Nothing is returned if there is nothing to write or to decide. */
function consider(ctx: Context, doc: PaperlessDocument, field: Candidate) {
  const same = equal(fieldValue(doc, field.field, field.checks), field.value);
  // An open choice has no value yet, but a person still has to make it.
  const undecided = !field.passed && field.value === null;
  if (same && !undecided) {
    if (field.passed) confirmLandedWrite(ctx, doc.id, field);
    return;
  }
  const conflict = humanOwned(ctx, doc, field);
  // Someone has set the type or sender by now, so the document needs no new name.
  if (conflict && field.newEntity) return;
  const change = stage(ctx, doc, field, conflict);
  return { change, ready: field.passed && !field.newEntity && !conflict };
}
/**
 * Writes what is safe and leaves the rest for review. `asked` names every field this step looked
 * at: what an earlier run left for review there is replaced, so values cannot contradict.
 */
export async function applyCandidates(
  ctx: Context,
  docId: number,
  fields: Candidate[],
  asked: string[] = fields.map(({ field }) => field),
) {
  const doc = await ctx.paperless.getDocument(docId);
  const recorded = fields.flatMap((field) => consider(ctx, doc, field) ?? []);
  const kept = new Set(recorded.map(({ change }) => change.id));
  const reject = ctx.db.prepare("UPDATE changes SET status='rejected' WHERE id=?");
  for (const change of heldChanges(ctx, docId))
    if (asked.includes(change.field_name) && !kept.has(change.id)) reject.run(change.id);
  const ready = recorded.filter((entry) => entry.ready).map(({ change }) => change);
  return applyChanges(ctx, docId, ready);
}

/** Resumes documents whose type and sender are settled, in the review or in Paperless itself. */
export function continueWaiting(ctx: Context, doc: PaperlessDocument): boolean {
  const reject = ctx.db.prepare("UPDATE changes SET status='rejected' WHERE id=?");
  const open = heldChanges(ctx, doc.id).filter((change) => {
    if (!NAMED.includes(change.field_name as NamedKind)) return false;
    if (doc[change.field_name] === null) return true;
    // It was set in Paperless in the meantime.
    if (!equal(doc[change.field_name], parseJson(change.original_value_json, null)))
      reject.run(change.id);
    return false;
  });
  if (open.length) return false;
  return (
    ctx.db
      .prepare(
        "UPDATE jobs SET state='queued',last_error=NULL,next_attempt_at=NULL,updated_at=? WHERE doc_id=? AND stage='metadata' AND state='waiting'",
      )
      .run(now(), doc.id).changes > 0
  );
}
async function afterReview(ctx: Context, docId: number) {
  const resumed = continueWaiting(ctx, await ctx.paperless.getDocument(docId));
  if (!resumed) await settleTags(ctx, docId);
}
export async function approveReview(ctx: Context, docId: number, selected?: string[]) {
  const chosen = heldChanges(ctx, docId).filter(({ id }) => !selected || selected.includes(id));
  const result = await applyChanges(ctx, docId, chosen, true);
  await afterReview(ctx, docId);
  return result;
}
export async function rejectReview(ctx: Context, docId: number, selected?: string[]) {
  const reject = ctx.db.prepare("UPDATE changes SET status='rejected' WHERE id=?");
  for (const { id } of heldChanges(ctx, docId))
    if (!selected || selected.includes(id)) reject.run(id);
  await afterReview(ctx, docId);
}
/** Replaces the proposed type or sender by the entry a person picked. */
export async function chooseEntity(ctx: Context, change: Change, entityId: number) {
  const kind = NAMED.find((name) => name === change.field_name);
  if (!kind) throw new Error("Only a type or a sender can be chosen");
  const entity = (await ctx.paperless.listEntities(kind)).find(({ id }) => id === entityId);
  if (!entity) throw new Error("The chosen entry does not exist");
  ctx.db
    .prepare(
      "UPDATE changes SET proposal_id=NULL,proposed_value_json=?,check_results_json=? WHERE id=?",
    )
    .run(json(entity.id), json({ ...checksOf(change), displayValue: entity.name }), change.id);
}

const pendingProposal = (ctx: Context, proposalId: string) => {
  const proposal = ctx.db.prepare("SELECT * FROM proposals WHERE id=?").get(proposalId) as
    | Proposal
    | undefined;
  if (!proposal) throw new Error("Entity proposal not found");
  if (proposal.status !== "pending") throw new Error("Proposal is already resolved");
  return proposal;
};
const stagedFor = (ctx: Context, proposalId: string) =>
  ctx.db
    .prepare("SELECT * FROM changes WHERE proposal_id=? AND status='staged'")
    .all(proposalId) as Change[];
async function chosenEntity(ctx: Context, proposal: Proposal, name: string, mappedId?: number) {
  const catalog = await ctx.paperless.listEntities(proposal.entity_kind);
  if (mappedId !== undefined) {
    const mapped = catalog.find(({ id }) => id === mappedId);
    if (!mapped) throw new Error("Mapped entity does not exist");
    return mapped;
  }
  // It may exist by now, for example after a crash between creating it and saving that here.
  return (
    catalog.find((entry) => normalize(entry.name, true) === normalize(name, true)) ??
    (await ctx.paperless.createEntity(proposal.entity_kind, name))
  );
}
export async function rejectProposal(ctx: Context, proposalId: string) {
  pendingProposal(ctx, proposalId);
  const changes = stagedFor(ctx, proposalId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare("UPDATE proposals SET status='rejected',resolved_at=? WHERE id=?")
      .run(now(), proposalId);
    ctx.db
      .prepare("UPDATE changes SET status='rejected' WHERE proposal_id=? AND status='staged'")
      .run(proposalId);
  })();
  await forEachDocument(ctx, changes, ({ doc_id }) => afterReview(ctx, Number(doc_id)));
}
/** A document that was deleted or cannot be written does not keep the others from continuing. */
async function forEachDocument(
  ctx: Context,
  changes: Change[],
  action: (change: Change) => Promise<unknown>,
) {
  const errors: unknown[] = [];
  for (const change of changes)
    try {
      await action(change);
    } catch (error) {
      const missing = error instanceof HttpError && error.status === 404;
      if (!missing || !(await forgetIfDeleted(ctx, Number(change.doc_id)))) errors.push(error);
    }
  if (errors.length) throw errors[0];
}
/** Creates the proposed name, or uses an existing entry instead, for every waiting document. */
export async function acceptProposal(ctx: Context, proposalId: string, mappedId?: number) {
  const proposal = pendingProposal(ctx, proposalId);
  const payload = parseJson<{ name: string }>(proposal.payload_json, { name: "" });
  const entity = await chosenEntity(ctx, proposal, payload.name, mappedId);
  const changes = stagedFor(ctx, proposalId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare("UPDATE proposals SET status='approved',payload_json=?,resolved_at=? WHERE id=?")
      .run(json({ ...payload, createdId: entity.id }), now(), proposalId);
    const update = ctx.db.prepare(
      "UPDATE changes SET proposed_value_json=?,check_results_json=? WHERE id=?",
    );
    for (const change of changes)
      update.run(
        json(entity.id),
        json({ ...checksOf(change), candidatePassed: true, displayValue: entity.name }),
        change.id,
      );
  })();
  await forEachDocument(ctx, changes, ({ id, doc_id }) => approveReview(ctx, Number(doc_id), [id]));
  return { resolved: changes.length };
}
