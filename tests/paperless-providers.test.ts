import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmClient } from "../src/providers/llm.js";
import { Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());
describe("Paperless client", () => {
  it("paginates without following third-party next URLs", async () => {
    fixture = new Fixture();
    fixture.pageSize = 1;
    expect(await fixture.ctx.paperless.listEntities("tag")).toHaveLength(5);
    expect(fixture.calls.every((call) => call.url.host === "paperless.test")).toBe(true);
  });
  it("uses delta tag mutation and preserves unrelated tags", async () => {
    fixture = new Fixture();
    await fixture.ctx.paperless.modifyTags(1, [11, 11], [10]);
    expect(fixture.docs.get(1)?.tags).toEqual([99, 11]);
    const call = fixture.calls.find((entry) => entry.url.pathname.endsWith("/bulk_edit/"));
    expect(call?.body).toEqual({
      documents: [1],
      method: "modify_tags",
      parameters: { add_tags: [11], remove_tags: [10] },
    });
    await expect(fixture.ctx.paperless.patchDocument(1, { tags: [] } as never)).rejects.toThrow(
      "Unsupported",
    );
  });
  it("disables matching on created entities and detects competitors", async () => {
    fixture = new Fixture();
    fixture.catalog.correspondents.push({ id: 8, name: "Native", matching_algorithm: 6 });
    const created = await fixture.ctx.paperless.createEntity("tag", "new");
    expect(created.matching_algorithm).toBe(0);
    expect(await fixture.ctx.paperless.findCompetingNativeMatchers()).toEqual([
      { id: 8, name: "Native", matching_algorithm: 6 },
    ]);
  });
  it("validates response schemas", async () => {
    fixture = new Fixture();
    fixture.fail = () => respond({ id: "invalid" });
    await expect(fixture.ctx.paperless.getDocument(1)).rejects.toThrow();
  });
  it("handles failed tasks and never logs response bodies in errors", async () => {
    fixture = new Fixture();
    fixture.fail = (url) =>
      url.pathname.endsWith("/tasks/")
        ? respond([{ task_id: "bad", status: "FAILURE" }])
        : respond({ sensitive: "private-body" }, 503);
    await expect(fixture.ctx.paperless.pollTask("bad")).rejects.toThrow("failed");
    await expect(fixture.ctx.paperless.getDocument(1)).rejects.toThrow("HTTP 503");
    await expect(fixture.ctx.paperless.getDocument(1)).rejects.not.toThrow("private-body");
  });
});
describe("decision model", () => {
  const choice = (criteria: Record<string, string>) =>
    ({ type: "choice", instructions: "pick", criteria }) as const;
  const noul = { type: "noul", instructions: "check" } as const;
  it("answers several questions with one request and records the usage", async () => {
    fixture = new Fixture();
    fixture.decide = (question) => (question.type === "choice" ? ["b", 0.7] : 0.01);
    const account = vi.fn();
    const client = fixture.ctx.decisions.withAccounting(account);
    expect(await client.decide("source", { x: choice({ a: "A", b: "B" }), y: noul })).toEqual({
      x: { value: "b", confidence: 0.7 },
      y: { value: "no", confidence: 0.99 },
    });
    expect(account).toHaveBeenCalledWith({ input_tokens: 100, output_tokens: 10, cost: 0.01 });
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0]?.body).toMatchObject({
      model: "google/gemini-decision-2",
      state: "source",
    });
  });
  it("takes a missing confidence from the probabilities and leaves refusals open", async () => {
    fixture = new Fixture();
    const answers = {
      sure: { type: "choice", choice: "a", probabilities: { a: 0.8, b: 0.2 } },
      bare: { type: "choice", choice: "a" },
      refused: { type: "refusal" },
    };
    fixture.fail = () =>
      respond({ model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } });
    const question = choice({ a: "A", b: "B" });
    const questions = { sure: question, bare: question, refused: question, missing: noul };
    expect(await fixture.ctx.decisions.decide("x", questions)).toEqual({
      sure: { value: "a", confidence: 0.8 },
      bare: { value: "a", confidence: 0 },
    });
  });
  it("rejects excessive choices, invalid probabilities, and unknown answers", async () => {
    fixture = new Fixture();
    const many = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [i, "value"]));
    await expect(fixture.ctx.decisions.decide("x", { x: choice(many) })).rejects.toThrow("255");
    const single = { x: choice({ a: "A" }) };
    await expect(fixture.ctx.decisions.decide("x", single)).rejects.toThrow("2 to 255");
    expect(fixture.calls).toHaveLength(0);
    fixture.decide = () => 1.1;
    await expect(fixture.ctx.decisions.decide("x", { x: noul })).rejects.toThrow();
    fixture.decide = () => ["unknown"];
    await expect(
      fixture.ctx.decisions.decide("x", { x: choice({ a: "A", b: "B" }) }),
    ).rejects.toThrow("unknown");
    fixture.decide = () => 0.5;
    await expect(
      fixture.ctx.decisions.decide("x", { x: choice({ a: "A", b: "B" }) }),
    ).rejects.toThrow("match");
  });
});
describe("OpenAI-compatible structured answers", () => {
  const schema = z.strictObject({ value: z.number().nullable() });
  const run = (route?: "cloud" | "local", client = fixture.ctx.llm) =>
    client.structured("answer", schema, "system", "{}", route);
  it("sends a strict schema and repairs an answer at most once", async () => {
    fixture = new Fixture();
    const answers = ["not json", '{"value":42}', '{"value":"x"}', '{"other":1}', '{"value":1}'];
    fixture.llm.answer = () => answers.shift();
    const account = vi.fn();
    expect(await run("cloud", fixture.ctx.llm.withAccounting(account))).toEqual({ value: 42 });
    expect(account).toHaveBeenCalledTimes(2);
    expect(fixture.calls[1]?.body).toMatchObject({
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", strict: true, schema: { additionalProperties: false } },
      },
      messages: expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining("Repair") }),
      ]),
    });
    await expect(run()).rejects.toThrow("requested structure");
    expect(answers).toHaveLength(1);
  });
  it.each([
    [{ message: { refusal: "no" } }, "refused"],
    [{ finish_reason: "length", message: { content: '{"value":1}' } }, "cut off"],
  ])("does not accept %j", async (choice, message) => {
    fixture = new Fixture();
    fixture.fail = () => respond({ choices: [choice] });
    await expect(run()).rejects.toThrow(message);
  });
  it("routes locally without a cloud key and rejects missing cloud credentials", async () => {
    fixture = new Fixture();
    fixture.llm.answer = () => ({ value: 42 });
    const client = new LlmClient(fixture.ctx.config.llm, {}, fixture.request);
    expect(await run("local", client)).toEqual({ value: 42 });
    expect(fixture.providerCalls("cloud.test")).toHaveLength(0);
    await expect(run("cloud", client)).rejects.toThrow("LLM_API_KEY");
  });
});
