import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueue, getJob, type Job, type Proposal, updateJob } from "../src/db/store.js";
import { acceptProposal, heldChanges, rejectReview } from "../src/pipeline/apply.js";
import { NONE } from "../src/pipeline/decide.js";
import { recoverLeases, retryJob, Worker } from "../src/pipeline/worker.js";
import type { JevQuestion } from "../src/providers/jev.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
let worker: Worker;
afterEach(() => {
  vi.useRealTimers();
  fixture?.close();
});
function setup(values = {}) {
  fixture = new Fixture();
  worker = new Worker(fixture.ctx);
  fixture.docs.set(1, document(1, { created: "2026-11-21", ...values }));
  fixture.llm.document_fields = () => ({
    title: "Rechnung Büromaterial",
    '"total"': { value: "1.234,56 EUR", quote: "Total 1.234,56 EUR" },
    '"invoice_number"': { value: "12345", quote: "Invoice 12345" },
  });
  return doc();
}
const doc = (id = 1) => fixture.docs.get(id) as ReturnType<typeof document>;
const jobs = (stage = "metadata") =>
  fixture.db.prepare("SELECT * FROM jobs WHERE stage=? ORDER BY rowid").all(stage) as Job[];
const runNow = (job?: Job) => job && updateJob(fixture.db, job.id, { next_attempt_at: null });
const reprocessed = () =>
  fixture.calls
    .filter(({ url }) => url.pathname === "/api/documents/reprocess/")
    .map(({ body }) => (body as { documents: number[] }).documents[0]);
const noType = (original: Fixture["jev"]) => (question: JevQuestion) =>
  question.instructions.startsWith("What type") ? ([NONE] as [string]) : original(question);

describe("one document", () => {
  it("decides, reads and writes every field after the request", async () => {
    setup();
    await worker.tick();
    expect(doc()).toMatchObject({
      title: "Rechnung Büromaterial",
      document_type: 2,
      correspondent: 1,
      tags: [99],
    });
    expect(doc().custom_fields).toEqual(
      expect.arrayContaining([
        { field: 101, value: "1234.56" },
        { field: 103, value: "12345" },
        { field: 104, value: true },
        { field: 105, value: "option-a" },
      ]),
    );
    expect(jobs()).toMatchObject([{ state: "done", last_error: null }]);
    // One request to decide, one to read, one to double-check amounts. No catalog check.
    expect(fixture.providerCalls("jev.test")).toHaveLength(2);
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    await worker.tick();
    expect(jobs()).toHaveLength(1);
  });
  it("reads fields only after a new type was decided by a person", async () => {
    setup();
    fixture.jev = noType(fixture.jev);
    fixture.llm.catalog_check = () => ({
      document_type: { decision: "new", id: null, name: "Lieferschein", quote: "Acme GmbH" },
    });
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "waiting" }]);
    expect(doc()).toMatchObject({ correspondent: 1, document_type: null, tags: [99, 11] });
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    await worker.tick();
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    const { id } = fixture.db.prepare("SELECT * FROM proposals").get() as Proposal;
    await acceptProposal(fixture.ctx, id);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    const input = JSON.parse(
      (fixture.providerCalls("cloud.test")[1]?.body as { messages: { content: string }[] })
        .messages[1]?.content ?? "{}",
    );
    expect(input).toMatchObject({ document_type: "Lieferschein", sender: "Acme GmbH" });
    expect(doc()).toMatchObject({ title: "Rechnung Büromaterial", tags: [99] });
  });
  it.each(["paperless", "reject"])("continues after a decision by %s", async (how) => {
    setup();
    fixture.jev = noType(fixture.jev);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "waiting" }]);
    if (how === "paperless") doc().document_type = 2;
    else await rejectReview(fixture.ctx, 1);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(doc().title).toBe("Rechnung Büromaterial");
    expect(heldChanges(fixture.ctx, 1)).toEqual([]);
  });
  it("asks again for choice fields of a type that the first request did not know", async () => {
    setup();
    fixture.ctx.config.fields.category = { documentTypes: ["Invoice"], ignore: false };
    await worker.tick();
    expect(doc().custom_fields).toContainEqual({ field: 105, value: "option-a" });
    expect(fixture.providerCalls("jev.test")).toHaveLength(3);
  });
  it("stops at text that nobody can read", async () => {
    setup();
    fixture.jev = () => 0.01;
    fixture.catalog.document_types = [];
    fixture.catalog.correspondents = [];
    fixture.jev = (question) => (question.type === "choice" ? [NONE] : 0.01);
    await worker.tick();
    expect(jobs()[0]).toMatchObject({ state: "failed", attempts: 1 });
    expect(jobs()[0]?.last_error).toContain("not readable");
    expect(doc().tags).toEqual([99, 12]);
    expect(fixture.providerCalls("cloud.test")).toHaveLength(0);
  });
});
describe("outages and retries", () => {
  it.each([
    ["cloud.test", 503],
    ["cloud.test", 401],
    ["jev.test", 402],
    ["paperless.test", 502],
  ])("waits as long as %s answers %i and pays for no step twice", async (host, status) => {
    setup();
    const job = enqueue(fixture.db, 1, "metadata", "job", fixture.ctx.configHash);
    vi.spyOn(worker, "discover").mockResolvedValue();
    fixture.fail = (url) => (url.host === host ? respond({}, status) : undefined);
    for (let attempt = 1; attempt <= 12; attempt++) {
      await worker.tick();
      expect(getJob(fixture.db, job.id)).toMatchObject({ state: "retry_wait", attempts: attempt });
      runNow(job);
    }
    expect(doc().tags).not.toContain(12);
    const before = fixture.providerCalls("jev.test").length;
    fixture.fail = undefined;
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    if (host === "cloud.test") expect(fixture.providerCalls("jev.test").length - before).toBe(1);
  });
  it("waits an hour at most between attempts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    setup();
    const job = enqueue(fixture.db, 1, "metadata", "job", fixture.ctx.configHash);
    updateJob(fixture.db, job.id, { attempts: 40 });
    fixture.fail = (url) => (url.host === "jev.test" ? respond({}, 503) : undefined);
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.next_attempt_at).toBe("2026-12-01T01:00:00.000Z");
  });
  it("gives up on useless answers after three attempts and lets a person retry", async () => {
    setup();
    fixture.llm.document_fields = () => "not json";
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker.tick();
      if (attempt < 2) runNow(jobs()[0]);
    }
    const [job] = jobs();
    expect(job).toMatchObject({ state: "failed", attempts: 3 });
    expect(doc().tags).toEqual([99, 12]);
    // One answer and one repair for each attempt.
    expect(fixture.providerCalls("cloud.test")).toHaveLength(6);
    fixture.llm.document_fields = () => ({ title: "Neu" });
    retryJob(fixture.ctx, job?.id ?? "");
    expect(() => retryJob(fixture.ctx, job?.id ?? "")).toThrow("not retryable");
    await worker.tick();
    expect(doc()).toMatchObject({ title: "Neu", tags: [99] });
  });
  it("does not count outages as useless answers", async () => {
    setup();
    fixture.fail = (url) => (url.host === "cloud.test" ? respond({}, 503) : undefined);
    for (let attempt = 0; attempt < 4; attempt++) {
      await worker.tick();
      runNow(jobs()[0]);
    }
    fixture.fail = undefined;
    fixture.llm.document_fields = () => "not json";
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "retry_wait", attempts: 5, failures: 1 }]);
  });
  it("starts over when the text changed", async () => {
    setup();
    fixture.fail = (url) => (url.host === "cloud.test" ? respond({}, 503) : undefined);
    await worker.tick();
    expect(fixture.providerCalls("jev.test")).toHaveLength(1);
    fixture.fail = undefined;
    doc().content = "Total 1.234,56 EUR";
    runNow(jobs()[0]);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(fixture.providerCalls("jev.test")).toHaveLength(3);
  });
  it("returns only expired running jobs to the queue", () => {
    setup();
    const expired = enqueue(fixture.db, 1, "metadata", "expired", fixture.ctx.configHash);
    const active = enqueue(fixture.db, 2, "metadata", "active", fixture.ctx.configHash);
    updateJob(fixture.db, expired.id, { state: "running", lease_expires_at: "2020-01-01" });
    updateJob(fixture.db, active.id, { state: "running", lease_expires_at: "2999-01-01" });
    recoverLeases(fixture.ctx);
    expect(getJob(fixture.db, expired.id)?.state).toBe("retry_wait");
    expect(getJob(fixture.db, active.id)?.state).toBe("running");
  });
});
describe("documents without text", () => {
  const pending = "[OCR pending: Mistral could not be reached]";
  it("asks for OCR once an hour until the text is there, then fills the fields", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    setup({ content: pending });
    await worker.tick();
    expect(jobs()).toEqual([]);
    expect(jobs("ocr")).toMatchObject([
      { state: "retry_wait", last_error: "Mistral could not be reached" },
    ]);
    expect(reprocessed()).toEqual([]);
    for (let hour = 1; hour <= 30; hour++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 1, hour, 0, 1)));
      await worker.tick();
      await worker.tick();
      expect(reprocessed()).toHaveLength(hour);
    }
    expect(jobs("ocr")).toMatchObject([{ state: "running", attempts: 30 }]);
    expect(doc().tags).toEqual([10, 99]);
    doc().content = document().content;
    await worker.tick();
    expect(jobs("ocr")).toMatchObject([{ state: "done", last_error: null }]);
    expect(doc()).toMatchObject({ document_type: 2, tags: [99] });
  });
  it("also queues documents nobody requested, and empty ones that were requested", async () => {
    setup({ content: "" });
    fixture.docs.set(2, document(2, { content: pending, tags: [99] }));
    fixture.docs.set(3, document(3, { content: "", tags: [99] }));
    await worker.tick();
    expect(jobs("ocr").map(({ doc_id }) => doc_id)).toEqual([2, 1]);
    expect(jobs()).toEqual([]);
  });
  it.each([
    "[OCR blocked: Mistral answered HTTP 422]",
    "[OCR blank]",
  ])("leaves %s to a person, who can ask for another attempt", async (content) => {
    setup({ content });
    await worker.tick();
    const [job] = jobs("ocr");
    expect(job?.state).toBe("failed");
    expect(reprocessed()).toEqual([]);
    retryJob(fixture.ctx, job?.id ?? "");
    await worker.tick();
    expect(reprocessed()).toEqual([1]);
    expect(jobs("ocr")).toMatchObject([{ state: "running" }]);
    updateJob(fixture.db, job?.id ?? "", { lease_expires_at: "2020-01-01" });
    await worker.tick();
    expect(jobs("ocr")).toMatchObject([{ state: "failed", attempts: 1 }]);
  });
});
