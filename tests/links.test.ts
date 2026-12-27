import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/cli.js";
import { type Change, enqueue, getJob, type Job, updateJob } from "../src/db/store.js";
import { LinkJob, linkDocuments } from "../src/links/job.js";
import { matchLinks } from "../src/links/match.js";
import { applyCandidates } from "../src/pipeline/apply.js";
import { recoverLeases, Worker } from "../src/pipeline/worker.js";
import { createApp } from "../src/web/server.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => {
  vi.useRealTimers();
  fixture?.close();
});
const rule = { matchFields: ["invoice_number"], minLength: 6, maxGroupSize: 6 };
const owner = (id: number, number: string, correspondent: number | null = 1) =>
  document(id, {
    content: "Invoice",
    tags: [99],
    correspondent,
    custom_fields: [{ field: 103, value: number }],
  });
const mention = (id: number, content: string, correspondent: number | null = 1) =>
  document(id, { content, tags: [99], correspondent });
function setup() {
  fixture = new Fixture((config) => {
    config.documentLinks = { enabled: true, intervalDays: 7, fields: { related: rule } };
  });
  fixture.catalog.custom_fields.push({ id: 200, name: "related", data_type: "documentlink" });
  fixture.docs.clear();
  for (const doc of [
    owner(1, "RE-2026-0012"),
    mention(2, "Mahnung\nzu Rechnung RE 2026/0012 vom 1.11.2026\nBitte zahlen"),
    mention(3, "Anderer Absender, RE-2026-0012", 5),
    mention(4, "RE-2026-00123 ist eine andere Nummer"),
  ])
    fixture.docs.set(doc.id, doc);
  return fixture;
}
const links = (id: number) =>
  fixture.docs.get(id)?.custom_fields.find((entry) => entry.field === 200)?.value;
const runs = () =>
  fixture.db.prepare("SELECT * FROM jobs WHERE stage='links' ORDER BY rowid").all() as Job[];

describe("link matching", () => {
  it("matches whole numbers across separators and ignores short and common ones", async () => {
    const documents = [
      owner(1, "RE-2026-0012"),
      mention(2, "Rechnung RE 2026/0012"),
      mention(12, "Verwendungszweck RE20260012"),
      mention(13, "Rechnung RE2026-0012"),
      mention(14, "Rechnung RE-20260012"),
      mention(3, "XRE-2026-0012 und RE-2026-00121"),
      owner(4, "12345"),
      mention(5, "PLZ 12345"),
      ...[6, 7, 8, 9, 15, 16, 17].map((id) => owner(id, "KD-777777")),
      owner(10, "ohne Ziffern"),
      mention(11, "ohne Ziffern"),
    ];
    const result = await matchLinks(documents, [103], rule);
    expect(result.pairs.map((pair) => pair.doc)).toEqual([2, 12, 13, 14]);
    expect({ ...result, pairs: result.pairs.slice(0, 2) }).toEqual({
      tooCommon: 1,
      pairs: [
        {
          doc: 2,
          target: 1,
          identifier: "RE-2026-0012",
          quote: "Rechnung RE 2026/0012",
          certain: true,
        },
        {
          doc: 12,
          target: 1,
          identifier: "RE-2026-0012",
          quote: "Verwendungszweck RE20260012",
          certain: true,
        },
      ],
    });
  });
  it("treats an unknown correspondent as uncertain and pairs two owners once", async () => {
    const result = await matchLinks([owner(1, "AB-1234", null), owner(2, "AB1234", null)], [103], {
      ...rule,
    });
    expect(result.pairs).toMatchObject([{ doc: 2, target: 1, certain: false }]);
  });
  it("finds every spelling, whichever owner comes first", async () => {
    const owners = [owner(1, "RE20260012"), owner(2, "RE-20260012"), owner(3, "RE2026-0012")];
    const texts = [mention(4, "Zu RE-2026-0012"), mention(5, "Zu RE2026 0012")];
    for (const order of [owners, owners.toReversed()]) {
      const { pairs } = await matchLinks([...order, ...texts], [103], rule);
      expect(new Set(pairs.map(({ doc }) => doc).filter((id) => id > 3))).toEqual(new Set([4, 5]));
    }
  });
  it("does not mix up numbers of different fields", async () => {
    const contract = owner(2, "AB-1234");
    contract.custom_fields = [{ field: 104, value: "AB-1234" }];
    contract.content = "Vertrag AB-1234";
    const result = await matchLinks([owner(1, "AB-1234"), contract], [103, 104], rule);
    expect(result.pairs).toEqual([]);
  });
});
describe("link run", () => {
  it("links the same sender without asking and lets the stronger model decide otherwise", async () => {
    setup();
    const doc = fixture.docs.get(2);
    if (doc)
      doc.custom_fields = [
        { field: 101, value: "5.00" },
        { field: 200, value: [4] },
      ];
    expect(await linkDocuments(fixture.ctx)).toEqual({
      documents: 4,
      linked: 2,
      rejected: 0,
      tooCommon: 0,
    });
    expect(fixture.docs.get(2)?.custom_fields).toEqual([
      { field: 101, value: "5.00" },
      { field: 200, value: [4, 1] },
    ]);
    expect(links(3)).toEqual([1]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
    expect(fixture.asked("document_link")).toMatchObject([{ model: "fixture-check" }]);
  });
  it("never repeats a rejected pair or a link that a person removed again", async () => {
    setup();
    fixture.llm.document_link = () => ({ belong_together: false });
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 1, rejected: 1 });
    expect(links(3)).toBeUndefined();
    const doc = fixture.docs.get(2);
    if (doc) doc.custom_fields = [];
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0, rejected: 0 });
    expect(links(2)).toBeUndefined();
    // Not even under another name of the field.
    for (const field of fixture.catalog.custom_fields) if (field.id === 200) field.name = "Neu";
    fixture.ctx.config.documentLinks.fields = { Neu: rule };
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0, rejected: 0 });
    expect(fixture.asked("document_link")).toHaveLength(1);
  });
  it("finishes a link whose write failed in the previous run", async () => {
    setup();
    let lost = true;
    fixture.fail = (_url, init) => (init.method === "PATCH" && lost ? respond({}, 503) : undefined);
    await expect(linkDocuments(fixture.ctx)).rejects.toThrow("503");
    lost = false;
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 2 });
    expect(links(2)).toEqual([1]);
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0 });
    expect(
      fixture.db
        .prepare("SELECT status FROM changes WHERE field_name='link:related:1' AND doc_id=2")
        .all(),
    ).toEqual([{ status: "applied" }]);
  });
  it("leaves an ignored field and one without a rule alone, also after a failed run", async () => {
    setup();
    fixture.fail = (_url, init) => (init.method === "PATCH" ? respond({}, 503) : undefined);
    await expect(linkDocuments(fixture.ctx)).rejects.toThrow("503");
    fixture.fail = undefined;
    fixture.ctx.config.fields.related = { ignore: true };
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0 });
    fixture.ctx.config.documentLinks.fields = {};
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0 });
    expect(links(2)).toBeUndefined();
  });
  it("does not lose a field when metadata and links are written at the same time", async () => {
    setup();
    const type = { field: "document_type", value: 2 };
    const total = {
      field: "custom:total",
      value: "5.00",
      checks: { customFieldId: 101 },
    };
    await Promise.all([linkDocuments(fixture.ctx), applyCandidates(fixture.ctx, 2, [type, total])]);
    expect(fixture.docs.get(2)?.custom_fields).toHaveLength(2);
  });
  it("skips documents that wait for metadata and reports without writing in a dry run", async () => {
    setup();
    expect(await runCommand(["links", "--dry-run"], fixture.ctx)).toMatchObject({
      linked: 1,
      rejected: 1,
    });
    fixture.docs.get(2)?.tags.push(10);
    enqueue(fixture.db, 3, "metadata", "busy", fixture.ctx.configHash);
    expect(await linkDocuments(fixture.ctx)).toMatchObject({ linked: 0, rejected: 0 });
    expect(fixture.calls.every((call) => call.method === "GET")).toBe(true);
    expect(fixture.db.prepare("SELECT * FROM changes").all() as Change[]).toHaveLength(0);
  });
});
describe("link schedule", () => {
  it("runs once per interval and repeats a failed run after a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-01T00:00:00Z");
    setup();
    const job = new LinkJob(fixture.ctx);
    await job.tick();
    vi.setSystemTime("2026-12-07T23:00:00Z");
    await job.tick();
    expect(runs()).toMatchObject([{ state: "done" }]);
    vi.setSystemTime("2026-12-08T00:00:00Z");
    fixture.fail = () => respond({}, 503);
    await job.tick();
    expect(runs()[1]).toMatchObject({ state: "failed", last_error: "Paperless: HTTP 503" });
    vi.setSystemTime("2026-12-08T12:00:00Z");
    await job.tick();
    expect(runs()).toHaveLength(2);
    vi.setSystemTime("2026-12-09T00:00:00Z");
    fixture.fail = undefined;
    await job.tick();
    expect(runs()[2]?.state).toBe("done");
  });
  it("stays separate from the metadata worker and can be retried in Activity", async () => {
    setup();
    fixture.catalog.custom_fields = fixture.catalog.custom_fields.filter(({ id }) => id !== 200);
    const job = new LinkJob(fixture.ctx);
    await job.tick();
    const failed = runs()[0];
    if (!failed) throw new Error("fixture");
    expect(failed.last_error).toBe("Custom field not found: related");
    fixture.ctx.config.documentLinks.enabled = true;
    const app = createApp(fixture.ctx);
    expect(await (await app.request("/einstellungen")).text()).toContain(
      "Custom field not found: related",
    );
    await app.request("/verknuepfung/lauf", {
      method: "POST",
      headers: { Origin: "http://localhost" },
    });
    await new Worker(fixture.ctx).tick();
    expect(runs().map(({ state }) => state)).toEqual(["failed", "queued"]);
    fixture.catalog.custom_fields.push({ id: 200, name: "related", data_type: "documentlink" });
    await job.tick();
    expect(runs().map(({ state }) => state)).toEqual(["failed", "done"]);
  });
  it("marks an interrupted run as failed and refuses a second active one", async () => {
    setup();
    const row = enqueue(fixture.db, 0, "links", "old", fixture.ctx.configHash);
    updateJob(fixture.db, row.id, { state: "running", lease_expires_at: "2999-01-01" });
    await expect(runCommand(["links"], fixture.ctx)).rejects.toThrow("already active");
    updateJob(fixture.db, row.id, { lease_expires_at: "2020-01-01" });
    recoverLeases(fixture.ctx);
    expect(getJob(fixture.db, row.id)?.state).toBe("running");
    await new LinkJob(fixture.ctx).tick();
    expect(getJob(fixture.db, row.id)?.state).toBe("failed");
    expect(await runCommand(["links"], fixture.ctx)).toMatchObject({ linked: 2 });
  });
});
