import { afterEach, describe, expect, it } from "vitest";
import type { Change, Proposal } from "../src/db/store.js";
import {
  acceptProposal,
  applyCandidates,
  approveReview,
  heldChanges,
  rejectProposal,
  rejectReview,
} from "../src/pipeline/apply.js";
import type { Candidate } from "../src/pipeline/context.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());
const type: Candidate = { field: "document_type", value: 2, passed: true };
const sender: Candidate = { field: "correspondent", value: 1, passed: true };
const total = (value: string | null, passed = true): Candidate => ({
  field: "custom:total",
  value,
  passed,
  checks: { customFieldId: 101 },
});
const newSender = (name: string): Candidate => ({
  field: "correspondent",
  value: name,
  passed: false,
  newEntity: { kind: "correspondent", name },
});
const held = (id = 1) => heldChanges(fixture.ctx, id);
const proposal = () =>
  fixture.db.prepare("SELECT * FROM proposals WHERE status='pending'").get() as Proposal;
const setup = (values = {}) => {
  fixture = new Fixture();
  fixture.docs.set(1, document(1, values));
  return fixture.docs.get(1) as ReturnType<typeof document>;
};

describe("writing", () => {
  it("writes safe values in one request, holds the others and keeps unrelated fields", async () => {
    const doc = setup({ custom_fields: [{ field: 999, value: "mine" }] });
    const result = await applyCandidates(fixture.ctx, 1, [type, sender, total("5.00")]);
    expect(result).toEqual({ applied: 3, conflicts: [] });
    expect(doc).toMatchObject({
      document_type: 2,
      correspondent: 1,
      custom_fields: [
        { field: 999, value: "mine" },
        { field: 101, value: "5.00" },
      ],
    });
    expect(fixture.calls.filter(({ method }) => method === "PATCH")).toHaveLength(1);
    await applyCandidates(fixture.ctx, 1, [total("6.00", false)]);
    expect(held()).toMatchObject([{ field_name: "custom:total", status: "staged" }]);
  });
  it("adds tags as a delta", async () => {
    const doc = setup();
    const tag = { field: "tag:finance", value: true, passed: true, checks: { tagId: 20 } };
    await applyCandidates(fixture.ctx, 1, [tag]);
    expect(doc.tags).toEqual([10, 99, 20]);
  });
  it("does not touch what a person set, not even after the database was lost", async () => {
    const doc = setup({ title: "Mein Titel", correspondent: 42 });
    await applyCandidates(fixture.ctx, 1, [
      sender,
      { field: "title", value: "KI-Titel", passed: true },
    ]);
    expect(doc).toMatchObject({ title: "Mein Titel", correspondent: 42 });
    expect(held()).toHaveLength(2);
  });
  it("does not bring back what a person removed", async () => {
    const doc = setup();
    const tag = { field: "tag:finance", value: true, passed: true, checks: { tagId: 20 } };
    await applyCandidates(fixture.ctx, 1, [total("5.00"), tag]);
    doc.custom_fields = [];
    doc.tags = [99];
    await applyCandidates(fixture.ctx, 1, [total("5.00"), tag]);
    expect(doc).toMatchObject({ custom_fields: [], tags: [99] });
    expect(held().map(({ field_name }) => field_name)).toEqual(["custom:total", "tag:finance"]);
  });
  it("replaces the file name as title and the import day as date", async () => {
    const doc = setup({ title: "Scan 2026.11", original_file_name: "Scan 2026.11.pdf" });
    const title = { field: "title", value: "Rechnung", passed: true };
    const created = { field: "created", value: "2026-11-02", passed: true };
    await applyCandidates(fixture.ctx, 1, [title, created]);
    expect(doc).toMatchObject({ title: "Rechnung", created: "2026-11-02" });
    // Its own earlier value may be improved, a date Paperless found in the text is held.
    await applyCandidates(fixture.ctx, 1, [{ ...title, value: "Stromrechnung" }]);
    expect(doc.title).toBe("Stromrechnung");
    fixture.docs.set(2, document(2, { created: "2026-10-30" }));
    await applyCandidates(fixture.ctx, 2, [created]);
    expect(fixture.docs.get(2)?.created).toBe("2026-10-30");
    expect(held(2)).toHaveLength(1);
  });
  it("replaces only the held values it looked at again", async () => {
    setup();
    await applyCandidates(fixture.ctx, 1, [{ ...sender, passed: false }, total("5.00", false)]);
    await applyCandidates(fixture.ctx, 1, [{ ...sender, value: 5, passed: false }]);
    expect(held().map((change) => [change.field_name, change.proposed_value_json])).toEqual([
      ["custom:total", '"5.00"'],
      ["correspondent", "5"],
    ]);
    await applyCandidates(fixture.ctx, 1, [], ["custom:total"]);
    expect(held()).toMatchObject([{ field_name: "correspondent" }]);
  });
  it("holds a value that Paperless did not store", async () => {
    setup();
    fixture.fail = (_url, init) => (init.method === "PATCH" ? respond(document()) : undefined);
    expect((await applyCandidates(fixture.ctx, 1, [type])).conflicts).toHaveLength(1);
    expect(held()).toMatchObject([{ status: "failed" }]);
    fixture.fail = undefined;
    expect((await approveReview(fixture.ctx, 1)).applied).toBe(1);
    expect(fixture.docs.get(1)?.document_type).toBe(2);
    await applyCandidates(fixture.ctx, 1, [total("5.00", false)]);
    await rejectReview(fixture.ctx, 1);
    expect(held()).toEqual([]);
  });
  it("recognises its own write after the answer of Paperless was lost", async () => {
    const doc = setup();
    let lost = false;
    fixture.fail = (_url, init) => {
      if (init.method === "PATCH") lost = true;
      else if (lost) return respond({}, 503);
    };
    await expect(applyCandidates(fixture.ctx, 1, [type, sender])).rejects.toThrow("503");
    fixture.fail = undefined;
    await applyCandidates(fixture.ctx, 1, [type, sender]);
    const rows = fixture.db.prepare("SELECT status,verified_at FROM changes").all() as Change[];
    expect(rows.map((row) => row.status)).toEqual(["applied", "applied"]);
    // A later run may therefore still correct the value.
    await applyCandidates(fixture.ctx, 1, [{ ...sender, value: 5 }]);
    expect(doc.correspondent).toBe(5);
  });
});
describe("review", () => {
  it("writes approved values and protects them from later runs", async () => {
    const doc = setup();
    const created = { field: "created", value: "2026-11-20", passed: false };
    await applyCandidates(fixture.ctx, 1, [{ ...sender, passed: false }, created]);
    await approveReview(fixture.ctx, 1);
    expect(doc).toMatchObject({ correspondent: 1, tags: [99] });
    await applyCandidates(fixture.ctx, 1, [
      { ...sender, value: 5 },
      { ...created, value: "2026-11-02", passed: true },
    ]);
    expect(doc).toMatchObject({ correspondent: 1, created: "2026-11-20" });
  });
  it("approves only selected values and only if nothing changed in the meantime", async () => {
    const doc = setup();
    await applyCandidates(fixture.ctx, 1, [{ ...sender, passed: false }, total("5.00", false)]);
    const [first] = held();
    if (!first) throw new Error("fixture");
    doc.correspondent = 7;
    expect((await approveReview(fixture.ctx, 1, [first.id])).conflicts).toEqual([first.id]);
    expect(doc.correspondent).toBe(7);
    // The decision in Paperless counts, so the proposal for it is gone. The other one stays.
    expect(held()).toMatchObject([{ field_name: "custom:total" }]);
    expect(doc).toMatchObject({ custom_fields: [], tags: [99, 11] });
    await approveReview(fixture.ctx, 1, [held()[0]?.id ?? ""]);
    expect(doc).toMatchObject({ custom_fields: [{ field: 101, value: "5.00" }], tags: [99] });
  });
  it("brings a held value up to date when a later run finds it again", async () => {
    const doc = setup();
    await applyCandidates(fixture.ctx, 1, [total("5.00", false)]);
    const [shown] = held();
    doc.custom_fields = [{ field: 101, value: "7.00" }];
    await applyCandidates(fixture.ctx, 1, [total("5.00", false)]);
    expect(held()).toHaveLength(1);
    // A page opened before the edit cannot approve over it.
    await approveReview(fixture.ctx, 1, [shown?.id ?? ""]);
    expect(doc.custom_fields).toEqual([{ field: 101, value: "7.00" }]);
    expect((await approveReview(fixture.ctx, 1)).conflicts).toEqual([]);
    expect(doc.custom_fields).toEqual([{ field: 101, value: "5.00" }]);
    // What was unsure before is written once it is certain.
    fixture.docs.set(2, document(2));
    await applyCandidates(fixture.ctx, 2, [total("5.00", false)]);
    await applyCandidates(fixture.ctx, 2, [total("5.00")]);
    expect(held(2)).toEqual([]);
  });
  it("cannot approve a value that does not fit the field", async () => {
    setup();
    const wrong = { ...total("viel", false), checks: { customFieldId: 101, typeValid: false } };
    await applyCandidates(fixture.ctx, 1, [wrong, { ...sender, value: null, passed: false }]);
    expect((await approveReview(fixture.ctx, 1)).applied).toBe(0);
  });
});
describe("new names", () => {
  it("creates a name once for all documents that wait for it", async () => {
    setup();
    fixture.docs.set(2, document(2));
    for (const id of [1, 2]) await applyCandidates(fixture.ctx, id, [newSender("Neue Firma")]);
    expect(await acceptProposal(fixture.ctx, proposal().id)).toEqual({ resolved: 2 });
    const created = fixture.catalog.correspondents.find(({ name }) => name === "Neue Firma");
    expect(created).toMatchObject({ matching_algorithm: 0 });
    for (const id of [1, 2]) expect(fixture.docs.get(id)?.correspondent).toBe(created?.id);
    await expect(acceptProposal(fixture.ctx, "missing")).rejects.toThrow("not found");
  });
  it("uses an existing entry instead, or keeps the document without one", async () => {
    const doc = setup();
    await applyCandidates(fixture.ctx, 1, [newSender("Acme Versand")]);
    const { id } = proposal();
    await expect(acceptProposal(fixture.ctx, id, 99)).rejects.toThrow("does not exist");
    await acceptProposal(fixture.ctx, id, 1);
    expect(doc.correspondent).toBe(1);
    await expect(rejectProposal(fixture.ctx, id)).rejects.toThrow("already resolved");
    fixture.docs.set(2, document(2));
    await applyCandidates(fixture.ctx, 2, [newSender("Werbung")]);
    await rejectProposal(fixture.ctx, proposal().id);
    expect(held(2)).toEqual([]);
    expect(fixture.docs.get(2)?.correspondent).toBeNull();
  });
  it("continues with the other documents when one of them was deleted", async () => {
    setup();
    for (const id of [2, 3]) fixture.docs.set(id, document(id));
    for (const id of [1, 2, 3]) await applyCandidates(fixture.ctx, id, [newSender("Neue Firma")]);
    await applyCandidates(fixture.ctx, 2, [total("5.00", false)]);
    fixture.docs.delete(2);
    await acceptProposal(fixture.ctx, proposal().id);
    for (const id of [1, 3]) expect(fixture.docs.get(id)?.correspondent).toBeGreaterThan(0);
    expect(held(2)).toEqual([]);
  });
  it("keeps a written value when only the tags could not be read", async () => {
    setup();
    await applyCandidates(fixture.ctx, 1, [newSender("Neue Firma")]);
    fixture.fail = (url) => (url.pathname === "/api/tags/" ? respond({}, 404) : undefined);
    await expect(acceptProposal(fixture.ctx, proposal().id)).rejects.toThrow("404");
    const row = fixture.db.prepare("SELECT status FROM changes WHERE field_name='correspondent'");
    expect(row.pluck().all()).toEqual(["applied"]);
  });
  it("needs no new name once a person has set the sender", async () => {
    const doc = setup();
    await applyCandidates(fixture.ctx, 1, [newSender("Neue Firma")]);
    doc.correspondent = 42;
    await applyCandidates(fixture.ctx, 1, [newSender("Neue Firma")]);
    expect(held()).toEqual([]);
    await acceptProposal(fixture.ctx, proposal().id);
    expect(doc.correspondent).toBe(42);
  });
  it("does not overwrite a sender that was set while the proposal waited", async () => {
    const doc = setup();
    await applyCandidates(fixture.ctx, 1, [newSender("Neue Firma")]);
    doc.correspondent = 42;
    await acceptProposal(fixture.ctx, proposal().id);
    expect(doc.correspondent).toBe(42);
  });
});
