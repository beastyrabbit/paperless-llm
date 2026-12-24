import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueue, getJob, updateJob } from "../src/db/store.js";
import { UNRESOLVED } from "../src/pipeline/shortlist.js";
import { recoverLeases, retryJob, Worker } from "../src/pipeline/worker.js";
import { Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());

function setup() {
  fixture = new Fixture((config) => {
    config.documentTypes.Invoice = {
      selectFields: [],
      openFields: [
        { name: "total", kind: "monetary", required: true, semanticCheck: true },
        { name: "invoice_date", kind: "date", required: true, semanticCheck: true },
      ],
    };
  });
  const job = enqueue(fixture.db, 1, "metadata", "bounded-metadata", fixture.ctx.configHash);
  const worker = new Worker(fixture.ctx);
  vi.spyOn(worker, "discover").mockResolvedValue();
  return { worker, job };
}

describe("durable bounded metadata processing", () => {
  it("stages a null L3 tag for review without failing the worker", async () => {
    fixture = new Fixture((config) => {
      config.tags.curated = { finance: "Financial documents" };
    });
    const original = fixture.jev;
    fixture.jev = (state, question) =>
      question.type === "noul" ? { type: "noul", noul: 0.5 } : original(state, question);
    fixture.completions = [
      JSON.stringify({
        fields: [{ field: "tag:finance", value: null, evidenceQuote: null, confidence: 0.5 }],
      }),
    ];
    const job = enqueue(fixture.db, 1, "metadata", "null-tag", fixture.ctx.configHash);
    const worker = new Worker(fixture.ctx);
    vi.spyOn(worker, "discover").mockResolvedValue();
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    expect(fixture.docs.get(1)?.tags).toEqual([99, 11]);
    expect(
      fixture.db.prepare("SELECT * FROM changes WHERE field_name='tag:finance'").get(),
    ).toMatchObject({ status: "staged", proposed_value_json: "null" });
  });

  it.each([
    "queued",
    "retry_wait",
  ] as const)("supersedes stale %s jobs without failed tags and discovers the current configuration", async (state) => {
    fixture = new Fixture();
    const old = enqueue(fixture.db, 1, "metadata", "old-config", "old-config");
    updateJob(fixture.db, old.id, {
      state,
      next_attempt_at: state === "retry_wait" ? "2099-01-01T00:00:00.000Z" : null,
    });
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(getJob(fixture.db, old.id)).toMatchObject({
      state: "failed",
      last_error: "Superseded by newer configuration",
      lease_owner: null,
      lease_expires_at: null,
    });
    expect(
      fixture.db.prepare("SELECT * FROM jobs WHERE config_hash=?").all(fixture.ctx.configHash),
    ).toEqual([expect.objectContaining({ state: "done" })]);
    expect(fixture.docs.get(1)).toMatchObject({ document_type: 2, correspondent: 1, tags: [99] });
    expect(
      fixture.calls
        .filter((call) => call.url.pathname.endsWith("/bulk_edit/"))
        .some((call) => JSON.stringify(call.body).includes('"add_tags":[12]')),
    ).toBe(false);
  });
  it("resumes a transient gate failure without repeating L2, L3 or completed checks", async () => {
    const { worker, job } = setup();
    fixture.completions = [
      JSON.stringify({
        fields: [
          {
            field: "custom:total",
            value: "1.234,56 EUR",
            evidenceQuote: "Total 1.234,56 EUR",
            confidence: 0.99,
          },
          {
            field: "custom:invoice_date",
            value: "21.11.2026",
            evidenceQuote: "Date 21.11.2026",
            confidence: 0.99,
          },
        ],
      }),
    ];
    let checks = 0;
    fixture.fail = (url, init) => {
      if (url.host === "jev.test" && String(init.body).includes('"type":"noul"')) {
        checks++;
        if (checks === 2) return respond({}, 503);
      }
    };
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("retry_wait");
    const progress = JSON.parse(getJob(fixture.db, job.id)?.response_json ?? "{}");
    expect(progress.checked).toHaveLength(1);
    expect(progress.extracted).toHaveLength(2);
    updateJob(fixture.db, job.id, { next_attempt_at: null });
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    expect(fixture.providerCalls("jev.test")).toHaveLength(5);
    expect(checks).toBe(3);
    expect(fixture.docs.get(1)?.custom_fields).toEqual([
      { field: 101, value: "1234.56" },
      { field: 102, value: "2026-11-21" },
    ]);
  });

  it("reads the fields of a type that only extraction resolved, in one second pass", async () => {
    fixture = new Fixture((config) => {
      config.documentTypes.Invoice = {
        selectFields: ["category"],
        openFields: [{ name: "total", kind: "monetary", required: false, semanticCheck: false }],
      };
    });
    const original = fixture.jev;
    fixture.jev = (state, question) =>
      question.type === "choice" && question.instructions.includes("document_type")
        ? { type: "choice", choice: UNRESOLVED, confidence: 0.99, probabilities: {} }
        : original(state, question);
    fixture.completions = [
      JSON.stringify({
        fields: [
          { field: "document_type", value: 2, evidenceQuote: "Invoice 12345", confidence: 0.9 },
        ],
      }),
      "invalid",
      "invalid",
      JSON.stringify({
        fields: [
          {
            field: "custom:total",
            value: "1.234,56 EUR",
            evidenceQuote: "Total 1.234,56 EUR",
            confidence: 0.9,
          },
        ],
      }),
    ];
    const job = enqueue(fixture.db, 1, "metadata", "late-type", fixture.ctx.configHash);
    const worker = new Worker(fixture.ctx);
    vi.spyOn(worker, "discover").mockResolvedValue();
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    // A retry resumes in the second pass and does not repeat the first one.
    retryJob(fixture.ctx, job.id);
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    expect(fixture.providerCalls("cloud.test")).toHaveLength(4);
    expect(fixture.docs.get(1)).toMatchObject({
      document_type: 2,
      custom_fields: expect.arrayContaining([
        { field: 101, value: "1234.56" },
        { field: 105, value: "option-a" },
      ]),
    });
    const second = fixture.providerCalls("cloud.test")[3]?.body as {
      messages: { content: string }[];
    };
    expect(JSON.parse(second.messages[1]?.content ?? "{}").allowedFields).toEqual(["custom:total"]);
  });

  it("does not automatically repeat an exhausted JSON repair cycle", async () => {
    const { worker, job } = setup();
    fixture.completions = ["invalid", "still invalid"];
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    await worker.tick();
    expect(fixture.providerCalls("cloud.test")).toHaveLength(2);
    expect(fixture.providerCalls("jev.test")).toHaveLength(2);
  });

  it("does not reuse extraction evidence after the source content changes", async () => {
    const { worker, job } = setup();
    fixture.fail = (url) => (url.host === "cloud.test" ? respond({}, 503) : undefined);
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("retry_wait");
    const doc = fixture.docs.get(1);
    if (doc) doc.content = "Human replaced source text";
    updateJob(fixture.db, job.id, { next_attempt_at: null });
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    expect(fixture.providerCalls("jev.test")).toHaveLength(2);
  });
});

describe("job recovery", () => {
  it("returns only expired running jobs to the queue", () => {
    fixture = new Fixture();
    const expired = enqueue(fixture.db, 1, "metadata", "expired", fixture.ctx.configHash);
    const active = enqueue(fixture.db, 2, "metadata", "active", fixture.ctx.configHash);
    updateJob(fixture.db, expired.id, { state: "running", lease_expires_at: "2020-01-01" });
    updateJob(fixture.db, active.id, { state: "running", lease_expires_at: "2999-01-01" });
    recoverLeases(fixture.ctx);
    expect(getJob(fixture.db, expired.id)).toMatchObject({
      state: "retry_wait",
      lease_expires_at: null,
    });
    expect(getJob(fixture.db, active.id)?.state).toBe("running");
  });

  it("tags an exhausted job as failed and completes it after an operator retry", async () => {
    const { worker, job } = setup();
    fixture.ctx.config.polling.maxAttempts = 1;
    fixture.fail = (url) => (url.host === "jev.test" ? respond({}, 503) : undefined);
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    expect(fixture.docs.get(1)?.tags).toEqual([99, 12]);
    fixture.fail = undefined;
    retryJob(fixture.ctx, job.id);
    expect(() => retryJob(fixture.ctx, job.id)).toThrow("not retryable");
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    expect(fixture.docs.get(1)?.correspondent).toBe(1);
    expect(fixture.docs.get(1)?.tags).not.toContain(12);
  });

  it("rejects stale saved metadata candidates when the content changed before retry", async () => {
    setup();
    fixture.fail = (url, init) =>
      init.method === "PATCH" && url.pathname === "/api/documents/1/"
        ? respond({}, 503)
        : undefined;
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    const job = fixture.db.prepare("SELECT * FROM jobs WHERE stage='metadata'").get() as {
      id: string;
      state: string;
    };
    expect(job.state).toBe("retry_wait");
    fixture.fail = undefined;
    const doc = fixture.docs.get(1);
    if (doc) doc.content = "Completely different content after reprocessing";
    updateJob(fixture.db, job.id, { next_attempt_at: null });
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    expect(fixture.docs.get(1)?.correspondent).toBeNull();
  });
});
