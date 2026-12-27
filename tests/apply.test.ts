import { afterEach, describe, expect, it } from "vitest";
import type { Change } from "../src/db/store.js";
import { applyCandidates, humanOwned } from "../src/pipeline/apply.js";
import type { Candidate } from "../src/pipeline/context.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());
const type: Candidate = { field: "document_type", value: 2 };
const sender: Candidate = { field: "correspondent", value: 1 };
const total = (value: string): Candidate => ({
  field: "custom:total",
  value,
  checks: { customFieldId: 101 },
});
const tag: Candidate = { field: "tag:finance", value: true, checks: { tagId: 20 } };
const setup = (values = {}) => {
  fixture = new Fixture();
  fixture.docs.set(1, document(1, values));
  return fixture.docs.get(1) as ReturnType<typeof document>;
};
const apply = (...candidates: Candidate[]) => applyCandidates(fixture.ctx, 1, candidates);
const rows = () => fixture.db.prepare("SELECT * FROM changes ORDER BY rowid").all() as Change[];

describe("writing", () => {
  it("writes all values in one request and keeps unrelated fields", async () => {
    const doc = setup({ custom_fields: [{ field: 999, value: "mine" }] });
    expect(await apply(type, sender, total("5.00"))).toBe(3);
    expect(doc).toMatchObject({
      document_type: 2,
      correspondent: 1,
      custom_fields: [
        { field: 999, value: "mine" },
        { field: 101, value: "5.00" },
      ],
    });
    expect(fixture.calls.filter(({ method }) => method === "PATCH")).toHaveLength(1);
  });
  it("adds tags as a delta", async () => {
    const doc = setup();
    await apply(tag);
    expect(doc.tags).toEqual([10, 99, 20]);
  });
  it("corrects what was there before and remembers it", async () => {
    const doc = setup({ title: "Scan", correspondent: 42 });
    await apply(sender, { field: "title", value: "Rechnung" });
    expect(doc).toMatchObject({ title: "Rechnung", correspondent: 1 });
    expect(rows().map((row) => row.original_value_json)).toEqual(["42", '"Scan"']);
  });
  it("never touches what a person changed or removed afterwards", async () => {
    const doc = setup();
    await apply(sender, total("5.00"), tag);
    doc.correspondent = 42;
    doc.custom_fields = [];
    doc.tags = [99];
    expect(humanOwned(fixture.ctx, doc, { field: "correspondent" })).toBe(true);
    expect(await apply(sender, total("6.00"), tag)).toBe(0);
    expect(doc).toMatchObject({ correspondent: 42, custom_fields: [], tags: [99] });
  });
  it("may improve its own values", async () => {
    const doc = setup();
    await apply(total("5.00"));
    await apply(total("6.00"));
    expect(doc.custom_fields).toEqual([{ field: 101, value: "6.00" }]);
  });
  it("reports a value that Paperless did not store", async () => {
    setup();
    fixture.fail = (_url, init) => (init.method === "PATCH" ? respond(document()) : undefined);
    await expect(apply(type)).rejects.toThrow("did not store document_type");
    expect(rows()).toMatchObject([{ status: "failed", verified_at: null }]);
  });
  it("recognises its own write after the answer of Paperless was lost", async () => {
    const doc = setup();
    let lost = false;
    fixture.fail = (_url, init) => {
      if (init.method === "PATCH") lost = true;
      else if (lost) return respond({}, 503);
    };
    await expect(apply(type, sender)).rejects.toThrow("503");
    fixture.fail = undefined;
    await apply(type, sender);
    expect(rows().map(({ status }) => status)).toEqual(["applied", "applied"]);
    await apply({ ...sender, value: 5 });
    expect(doc.correspondent).toBe(5);
  });
  it("does not write over a change made at the same moment", async () => {
    const doc = setup();
    let reads = 0;
    fixture.fail = (url, init) => {
      if (url.pathname === "/api/documents/1/" && init.method === "GET" && ++reads === 2)
        doc.correspondent = 42;
      return undefined;
    };
    await apply(sender);
    expect(doc.correspondent).toBe(42);
    expect(rows()).toMatchObject([{ status: "rejected" }]);
  });
});
