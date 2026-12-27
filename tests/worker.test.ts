import { afterEach, describe, expect, it, vi } from "vitest";
import { type Change, enqueue, getJob, type Job, updateJob } from "../src/db/store.js";
import { processOne, startBackfill, stopBackfill } from "../src/pipeline/archive.js";
import { NONE } from "../src/pipeline/decide.js";
import { claim, recoverLeases, retryJob, Worker } from "../src/pipeline/worker.js";
import type { DecisionQuestion } from "../src/providers/decisions.js";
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
const noType = (original: Fixture["decide"]) => (question: DecisionQuestion) =>
  question.instructions.startsWith("What type") ? ([NONE] as [string]) : original(question);
const written = () =>
  Object.fromEntries(
    (
      fixture.db
        .prepare(
          "SELECT * FROM changes WHERE status='applied' AND check_results_json NOT LIKE '%found%'",
        )
        .all() as Change[]
    ).map((row) => [row.field_name, JSON.parse(row.proposed_value_json ?? "null")]),
  );

describe("one document", () => {
  it("fills every field without a person and without the stronger model", async () => {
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
    // One request to decide and one to double-check amounts.
    expect(fixture.providerCalls("decision.test")).toHaveLength(2);
    expect(fixture.asked("field_check")).toHaveLength(0);
    expect(fixture.asked("document_type")).toHaveLength(0);
    await worker.tick();
    expect(jobs()).toHaveLength(1);
  });
  it("creates a missing type and sender by itself", async () => {
    setup();
    doc().content = `Neue Firma\n${doc().content}`;
    fixture.decide = noType(fixture.decide);
    fixture.llm.document_type = () => ({ decision: "new", id: null, name: "Lieferschein" });
    fixture.sender = () => [
      ["search_senders", { query: "Neue Firma" }],
      ["answer", { decision: "new", id: null, name: "Neue Firma", quote: "Neue Firma" }],
    ];
    await worker.tick();
    const type = fixture.catalog.document_types.find(({ name }) => name === "Lieferschein");
    const sender = fixture.catalog.correspondents.find(({ name }) => name === "Neue Firma");
    expect(doc()).toMatchObject({ document_type: type?.id, correspondent: sender?.id });
    expect(jobs()).toMatchObject([{ state: "done" }]);
    // The new names are the context for reading the other fields.
    const input = JSON.parse(fixture.asked("document_fields")[0]?.messages[1]?.content ?? "{}");
    expect(input).toMatchObject({ document_type: "Lieferschein", sender: "Neue Firma" });
  });
  it("lets the stronger model decide about doubtful values and corrections", async () => {
    setup({ custom_fields: [{ field: 103, value: "99999" }] });
    fixture.llm.document_fields = () => ({
      '"total"': { value: "1.234,56 EUR", quote: "steht nicht da" },
      '"invoice_number"': { value: "12345", quote: "Invoice 12345" },
      '"invoice_date"': { value: "2026-11-21", quote: "steht nicht da" },
    });
    fixture.llm.field_check = () => ({
      f0: { value: "1.234,56", quote: "Total 1.234,56 EUR" },
      f1: { value: null, quote: null },
      f2: { value: "12345", quote: "Invoice 12345" },
    });
    await worker.tick();
    const [request] = fixture.asked("field_check");
    expect(request?.model).toBe("fixture-check");
    expect(JSON.parse(request?.messages[1]?.content ?? "{}").fields.f2).toMatchObject({
      reading: "12345",
      current_value: "99999",
    });
    expect(written()).toMatchObject({
      "custom:total": "1234.56",
      "custom:invoice_number": "12345",
    });
    expect(written()).not.toHaveProperty("custom:invoice_date");
  });
  it("never writes what even the stronger model cannot show in the text", async () => {
    setup();
    fixture.llm.document_fields = () => ({ '"total"': { value: "7,00", quote: "nirgends" } });
    fixture.llm.field_check = () => ({ f0: { value: "7,00", quote: "nirgends" } });
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(written()).not.toHaveProperty("custom:total");
  });
  it("leaves the type and the sender alone after a person has changed them", async () => {
    setup();
    await worker.tick();
    doc().correspondent = 42;
    doc().document_type = 43;
    doc().tags = [10];
    fixture.calls.length = 0;
    await worker.tick();
    expect(doc()).toMatchObject({ correspondent: 42, document_type: 43 });
    expect(fixture.asked("sender")).toHaveLength(0);
  });
  it("never brings back a value that was right and that a person removed", async () => {
    setup({ correspondent: 1, document_type: 2 });
    await worker.tick();
    expect(written()).not.toHaveProperty("correspondent");
    Object.assign(doc(), { correspondent: null, document_type: null, tags: [10] });
    await worker.tick();
    expect(jobs().at(-1)?.state).toBe("done");
    expect(doc()).toMatchObject({ correspondent: null, document_type: null });
  });
  it("keeps what a person sets while a run waits for Paperless", async () => {
    setup();
    fixture.fail = (_url, init) => (init.method === "PATCH" ? respond({}, 503) : undefined);
    await worker.tick();
    fixture.fail = undefined;
    Object.assign(doc(), { correspondent: 42, document_type: 43 });
    runNow(jobs()[0]);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(doc()).toMatchObject({ correspondent: 42, document_type: 43 });
  });
  it("leaves choices alone that have been made, and those of a former type", async () => {
    setup({ document_type: 3, custom_fields: [{ field: 104, value: false }] });
    fixture.catalog.document_types.push({ id: 3, name: "Letter" });
    fixture.ctx.config.fields.category = { documentTypes: ["Letter"], ignore: false };
    fixture.llm.document_type = () => ({ decision: "existing", id: 2, name: null });
    await worker.tick();
    expect(doc().document_type).toBe(2);
    expect(doc().custom_fields).toContainEqual({ field: 104, value: false });
    expect(doc().custom_fields.some(({ field }) => field === 105)).toBe(false);
  });
  it("leaves out fields of the former type when somebody changes it in the meantime", async () => {
    setup({ document_type: 2 });
    doc().content = `Neue Firma\n${doc().content}`;
    fixture.catalog.document_types.push({ id: 3, name: "Letter" });
    fixture.ctx.config.fields.category = { documentTypes: ["Invoice"], ignore: false };
    fixture.sender = () => [
      ["search_senders", { query: "Neue Firma" }],
      ["answer", { decision: "new", id: null, name: "Neue Firma", quote: "Neue Firma" }],
    ];
    fixture.fail = (url, init) => {
      if (init.method === "POST" && url.pathname.endsWith("/correspondents/"))
        doc().document_type = 3;
      return undefined;
    };
    await worker.tick();
    expect(doc().document_type).toBe(3);
    expect(doc().custom_fields.some(({ field }) => field === 105)).toBe(false);
  });
  it("leaves out read fields of the former type when somebody changes it meanwhile", async () => {
    setup({ document_type: 2 });
    fixture.catalog.document_types.push({ id: 3, name: "Letter" });
    fixture.ctx.config.fields.invoice_number = { documentTypes: ["Invoice"], ignore: false };
    const read = fixture.llm.document_fields;
    fixture.llm.document_fields = (input) => {
      doc().document_type = 3;
      return read?.(input);
    };
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(written()).toHaveProperty("custom:total");
    expect(written()).not.toHaveProperty("custom:invoice_number");
  });
  it("respects what a person changed in a field that was renamed later", async () => {
    setup();
    await worker.tick();
    const number = doc().custom_fields.find(({ field }) => field === 103);
    if (number) number.value = "Von Hand";
    for (const field of fixture.catalog.custom_fields)
      if (field.id === 103) field.name = "Belegnummer";
    fixture.llm.document_fields = () => ({
      '"Belegnummer"': { value: "12345", quote: "Invoice 12345" },
    });
    doc().tags = [10];
    await worker.tick();
    expect(jobs().at(-1)?.state).toBe("done");
    expect(doc().custom_fields).toContainEqual({ field: 103, value: "Von Hand" });
  });
  it("asks for choice fields of a type that the first request did not know", async () => {
    setup();
    fixture.ctx.config.fields.category = { documentTypes: ["Invoice"], ignore: false };
    await worker.tick();
    expect(doc().custom_fields).toContainEqual({ field: 105, value: "option-a" });
    expect(fixture.providerCalls("decision.test")).toHaveLength(3);
  });
  it("stops at text that nobody can read", async () => {
    setup();
    fixture.decide = (question) => (question.type === "choice" ? [NONE] : 0.01);
    await worker.tick();
    expect(jobs()[0]).toMatchObject({ state: "failed", attempts: 1 });
    expect(jobs()[0]?.last_error).toContain("not readable");
    expect(doc().tags).toEqual([99, 12]);
    expect(fixture.providerCalls("cloud.test")).toHaveLength(0);
    // A person who asks again gets a new answer.
    fixture.decide = (question) =>
      question.type === "choice" ? [Object.keys(question.criteria)[0] ?? ""] : 0.99;
    retryJob(fixture.ctx, jobs()[0]?.id ?? "");
    await worker.tick();
    expect(jobs()[0]?.state).toBe("done");
  });
});
describe("outages and retries", () => {
  it.each([
    ["cloud.test", 503],
    ["cloud.test", 401],
    ["decision.test", 402],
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
    const before = fixture.providerCalls("decision.test").length;
    fixture.fail = undefined;
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    if (host === "cloud.test")
      expect(fixture.providerCalls("decision.test").length - before).toBe(1);
  });
  it("creates nothing twice when writing fails afterwards", async () => {
    setup();
    fixture.decide = noType(fixture.decide);
    fixture.llm.document_type = () => ({ decision: "new", id: null, name: "Lieferschein" });
    fixture.fail = (_url, init) => (init.method === "PATCH" ? respond({}, 503) : undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker.tick();
      runNow(jobs()[0]);
    }
    fixture.fail = undefined;
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(
      fixture.catalog.document_types.filter(({ name }) => name === "Lieferschein"),
    ).toHaveLength(1);
    expect(fixture.asked("document_type")).toHaveLength(1);
  });
  it("searches a sender once while the stronger model is down", async () => {
    setup();
    fixture.sender = () => [
      ["search_senders", { query: "x" }],
      ["answer", { decision: "unclear", id: null, name: null, quote: null }],
    ];
    fixture.fail = (url) =>
      url.host === "cloud.test" &&
      (fixture.calls.at(-1)?.body as { model: string }).model === "fixture-check"
        ? respond({}, 503)
        : undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      await worker.tick();
      runNow(jobs()[0]);
    }
    expect(fixture.asked("sender").filter(({ model }) => model === "fixture")).toHaveLength(2);
  });
  it("waits an hour at most between attempts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    setup();
    const job = enqueue(fixture.db, 1, "metadata", "job", fixture.ctx.configHash);
    updateJob(fixture.db, job.id, { attempts: 40 });
    fixture.fail = (url) => (url.host === "decision.test" ? respond({}, 503) : undefined);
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
    expect(job).toMatchObject({ state: "failed", failures: 3 });
    expect(doc().tags).toEqual([99, 12]);
    // One answer and one repair for each attempt.
    expect(fixture.asked("document_fields")).toHaveLength(6);
    fixture.llm.document_fields = () => ({ title: "Neu" });
    retryJob(fixture.ctx, job?.id ?? "");
    expect(() => retryJob(fixture.ctx, job?.id ?? "")).toThrow("not retryable");
    await worker.tick();
    expect(doc()).toMatchObject({ title: "Neu", tags: [99] });
  });
  it("neither counts a broken connection nor stores what a service answered", async () => {
    setup();
    const failing = (body: BodyInit) => (url: URL) =>
      url.host === "decision.test" ? new Response(body, { status: 200 }) : undefined;
    const broken = () =>
      new ReadableStream({ start: (stream) => stream.error(new DOMException("", "TimeoutError")) });
    fixture.fail = (url) => failing(broken())(url);
    for (let attempt = 0; attempt < 4; attempt++) {
      await worker.tick();
      runNow(jobs()[0]);
    }
    expect(jobs()).toMatchObject([{ state: "retry_wait", failures: 0 }]);
    fixture.fail = failing("Secret text of the document");
    await worker.tick();
    expect(jobs()[0]?.last_error).toBe("Decision: the answer is not JSON");
    const answers = { "Secret text": { type: "noul", noul: 2 } };
    fixture.fail = failing(JSON.stringify({ model: "m", answers }));
    runNow(jobs()[0]);
    await worker.tick();
    expect(jobs()[0]).toMatchObject({ failures: 2 });
    expect(jobs()[0]?.last_error).toContain("another form than expected");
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
  it("takes a leftover request tag for no new request and removes it later", async () => {
    setup();
    fixture.llm.document_fields = () => "not json";
    fixture.fail = (url) => (url.pathname.endsWith("/bulk_edit/") ? respond({}, 403) : undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let attempt = 0; attempt < 6; attempt++) {
      await worker.tick();
      if (jobs()[0]?.state === "retry_wait") runNow(jobs()[0]);
    }
    expect(jobs()).toMatchObject([{ state: "failed", tag_left: 1 }]);
    expect(fixture.asked("document_fields")).toHaveLength(6);
    fixture.fail = undefined;
    await worker.tick();
    expect(doc().tags).toEqual([99, 12]);
    expect(jobs()).toMatchObject([{ state: "failed", tag_left: 0 }]);
    // Now the tag means a new request again.
    doc().tags = [99, 10];
    await worker.tick();
    expect(jobs()).toHaveLength(2);
  });
  it.each(["text", "configuration"])("starts over when the %s changed", async (what) => {
    setup();
    fixture.fail = (url) => (url.host === "cloud.test" ? respond({}, 503) : undefined);
    await worker.tick();
    expect(fixture.providerCalls("decision.test")).toHaveLength(1);
    fixture.fail = undefined;
    if (what === "text") doc().content += "\nEnde";
    else worker = new Worker({ ...fixture.ctx, configHash: "changed" });
    runNow(jobs()[0]);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(3);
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
describe("new documents", () => {
  it("are processed without a tag, old ones are not", async () => {
    setup({ tags: [99] });
    fixture.docs.set(2, document(2, { tags: [99], added: "2025-05-01T10:00:00+02:00" }));
    await worker.tick();
    expect(jobs()).toMatchObject([{ doc_id: 1, state: "done" }]);
    // Once only, whatever happens to the list later.
    fixture.db.prepare("DELETE FROM service_state WHERE key='archive_synced'").run();
    await worker.tick();
    expect(jobs()).toHaveLength(1);
  });
});
describe("old documents", () => {
  const old = (id: number, values = {}) =>
    document(id, { tags: [99], added: "2025-05-01T10:00:00Z", content: "Alter Text", ...values });
  /** What the plugin does when Paperless reprocesses a document. */
  const read = (id: number) => {
    expect(doc(id).content).toBe("[OCR pending: not read yet]");
    doc(id).content = document().content;
  };
  it("are read by Mistral again before anything else", async () => {
    setup();
    fixture.docs.clear();
    fixture.docs.set(1, old(1));
    await worker.tick();
    expect(jobs()).toEqual([]);
    expect(startBackfill(fixture.ctx, 1)).toBe(1);
    await worker.tick();
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
    await worker.tick();
    expect(reprocessed()).toEqual([1]);
    read(1);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(doc()).toMatchObject({ document_type: 2, correspondent: 1 });
    expect(fixture.db.prepare("SELECT * FROM service_state WHERE key LIKE 'text:%'").all()).toEqual(
      [],
    );
    // A second run uses the text from Mistral.
    doc().tags = [10];
    await worker.tick();
    expect(reprocessed()).toHaveLength(1);
    expect(jobs()).toHaveLength(2);
  });
  it("get their text back if Mistral finds none, and are never filled from it", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    doc().content = "[OCR blank]";
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect(jobs().at(-1)).toMatchObject({ state: "done" });
    // Asking again means that Mistral reads it again.
    doc().tags = [10];
    await worker.tick();
    expect(doc().content).toBe("[OCR pending: not read yet]");
    await worker.tick();
    expect(reprocessed().length).toBeGreaterThan(0);
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
  it("are not filled from the old text when the answer to putting it back is lost", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    doc().content = "[OCR blank]";
    let lost = 0;
    fixture.fail = (_url, init) => {
      if (init.method !== "PATCH" || !String(init.body).includes("Alter Text") || lost++) return;
      doc().content = "Alter Text";
      return respond({}, 502);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let tick = 0; tick < 3; tick++) await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect(jobs()).toMatchObject([{ state: "done", last_error: "no text" }]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
  it("keep a text that somebody has entered in the meantime", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    doc().content = "[OCR blank]";
    fixture.fail = (url) => {
      if (url.pathname.endsWith("/bulk_edit/")) doc().content = "Von Hand";
      return undefined;
    };
    await worker.tick();
    expect(doc().content).toBe("Von Hand");
  });
  it("keep their old text while they are in the trash", async () => {
    setup();
    fixture.docs.set(1, old(1));
    fixture.docs.set(2, old(2));
    await worker.tick();
    startBackfill(fixture.ctx, 2);
    await worker.tick();
    const saved = () =>
      fixture.db.prepare("SELECT value FROM service_state WHERE key='text:1'").all();
    const look = async () => {
      fixture.db.prepare("DELETE FROM service_state WHERE key='archive_synced'").run();
      await worker.tick();
    };
    fixture.trash.set(1, doc());
    fixture.docs.delete(1);
    await look();
    expect(saved()).toEqual([{ value: "Alter Text" }]);
    fixture.trash.clear();
    await look();
    expect(saved()).toEqual([]);
  });
  it("are filled as well when they come back from the trash and are started again", async () => {
    setup();
    fixture.docs.set(1, old(1));
    fixture.docs.set(2, old(2));
    await worker.tick();
    startBackfill(fixture.ctx, 2);
    await worker.tick();
    await worker.tick();
    expect(jobs("ocr")).toMatchObject([{ state: "running" }, { state: "running" }]);
    const trashed = doc();
    fixture.trash.set(1, trashed);
    fixture.docs.delete(1);
    fixture.db.prepare("DELETE FROM service_state WHERE key='archive_synced'").run();
    await worker.tick();
    fixture.docs.set(1, trashed);
    fixture.trash.clear();
    fixture.db.prepare("DELETE FROM service_state WHERE key='archive_synced'").run();
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    const before = reprocessed().filter((id) => id === 1).length;
    expect(processOne(fixture.ctx, 1)).toBe(true);
    await worker.tick();
    await worker.tick();
    expect(reprocessed().filter((id) => id === 1)).toHaveLength(before + 1);
    read(1);
    await worker.tick();
    expect(jobs().filter(({ doc_id }) => doc_id === 1)).toMatchObject([{ state: "done" }]);
    expect(doc().document_type).toBe(2);
  });
  it("get their text back when a batch is stopped while the queue looks at them", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    fixture.fail = (url) => {
      if (url.searchParams.has("id__in")) stopBackfill(fixture.ctx);
      return undefined;
    };
    await worker.tick();
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect(reprocessed()).toEqual([]);
  });
  it("get their text back when Paperless stored the marker but its answer was lost", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    fixture.fail = (_url, init) => {
      if (init.method !== "PATCH" || !String(init.body).includes("OCR pending")) return;
      doc().content = "[OCR pending: not read yet]";
      return respond({}, 502);
    };
    await worker.tick();
    fixture.fail = undefined;
    stopBackfill(fixture.ctx);
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
  });
  it("get their text back when a batch is stopped before Mistral was asked", async () => {
    setup();
    fixture.docs.set(1, old(1));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    stopBackfill(fixture.ctx);
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect(jobs()).toEqual([]);
    expect(reprocessed()).toEqual([]);
  });
  it("keep a value somebody changes while they wait for Mistral", async () => {
    setup();
    fixture.docs.set(1, old(1, { title: "scan" }));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    doc().title = "Von Hand";
    read(1);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(doc().title).toBe("Von Hand");
  });
  it("go on when their text is there, even while many others wait", async () => {
    setup();
    fixture.docs.clear();
    for (let id = 1; id <= 12; id++) {
      enqueue(fixture.db, id, "metadata", `backfill:x:${id}`, "h");
      const ocr = enqueue(fixture.db, id, "ocr", `ocr:${id}`, "h");
      updateJob(fixture.db, ocr.id, { state: id === 12 ? "done" : "retry_wait" });
    }
    expect(claim(fixture.ctx, "me")?.doc_id).toBe(12);
    expect(claim(fixture.ctx, "me")).toBeUndefined();
  });
  it("keep their text if Mistral does not read this kind of file", async () => {
    setup();
    fixture.docs.set(1, old(1, { mime_type: "message/rfc822", content: document().content }));
    await worker.tick();
    startBackfill(fixture.ctx, 1);
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    expect(reprocessed()).toEqual([]);
  });
  it("wait for Mistral in small groups, and new documents go first", async () => {
    setup();
    for (let id = 1; id <= 15; id++) fixture.docs.set(id, old(id));
    await worker.tick();
    startBackfill(fixture.ctx, 100);
    await worker.tick();
    expect(jobs("ocr")).toHaveLength(10);
    expect(
      [...fixture.docs.values()].filter(({ content }) => content === "Alter Text"),
    ).toHaveLength(5);
    enqueue(fixture.db, 99, "metadata", "new:99", "h");
    expect(claim(fixture.ctx, "me")?.doc_id).toBe(99);
    expect(claim(fixture.ctx, "me")).toBeUndefined();
  });
});
describe("documents without text", () => {
  const pending = "[OCR pending: Mistral could not be reached]";
  it("asks for OCR once an hour until the text is there, then fills the fields", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    setup({ content: pending });
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "retry_wait" }]);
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
    doc().content = document().content;
    await worker.tick();
    expect(jobs("ocr")).toMatchObject([{ state: "done", last_error: null }]);
    expect(doc()).toMatchObject({ document_type: 2, tags: [99] });
  });
  it("finishes a document without any text by itself", async () => {
    setup({ content: "[OCR blank]" });
    await worker.tick();
    await worker.tick();
    expect(jobs().every(({ state }) => state === "done")).toBe(true);
    expect(jobs("ocr")).toMatchObject([{ state: "done", last_error: "no text" }]);
    expect(doc().tags).toEqual([99]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
  it("fails a file Mistral cannot read at once, and reads it again on request", async () => {
    setup({ content: "[OCR blocked: Mistral answered HTTP 422]" });
    await worker.tick();
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "failed", last_error: "Mistral answered HTTP 422" }]);
    expect(jobs("ocr")).toMatchObject([{ state: "done" }]);
    expect(doc().tags).toEqual([99, 12]);
    expect(reprocessed()).toEqual([]);
    retryJob(fixture.ctx, jobs()[0]?.id ?? "");
    await worker.tick();
    await worker.tick();
    expect(reprocessed()).toEqual([1]);
    expect(jobs()).toMatchObject([{ state: "retry_wait" }]);
  });
  it("finishes an empty file Mistral does not read, instead of waiting for it", async () => {
    setup({ content: "", mime_type: "message/rfc822" });
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done", last_error: "no text" }]);
    expect(reprocessed()).toEqual([]);
  });
  it("does not let one document without text stop the others", async () => {
    setup({ content: "[OCR blank]" });
    fixture.docs.set(2, document(2));
    vi.spyOn(console, "error").mockImplementation(() => {});
    fixture.fail = (url, init) =>
      url.pathname.endsWith("/bulk_edit/") && String(init.body).includes("[1]")
        ? respond({}, 403)
        : undefined;
    await worker.tick();
    expect(fixture.docs.get(2)?.document_type).toBe(2);
  });
  it("keeps the queue going when Paperless refuses one document", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    setup();
    for (const id of [2, 3]) fixture.docs.set(id, document(id, { content: pending, tags: [99] }));
    await worker.tick();
    vi.setSystemTime(new Date("2026-12-01T02:00:00Z"));
    fixture.fail = (url, init) =>
      url.pathname.endsWith("/reprocess/") && String(init.body).includes("[2]")
        ? respond({}, 400)
        : undefined;
    fixture.docs.set(4, document(4));
    await worker.tick();
    expect(reprocessed()).toEqual([2, 3]);
    expect(jobs("ocr").map(({ state }) => state)).toEqual(["retry_wait", "running"]);
    expect(fixture.docs.get(4)?.document_type).toBe(2);
  });
});
