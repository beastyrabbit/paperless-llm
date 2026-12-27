import { vi } from "vitest";
import { type Config, parseConfig } from "../src/config/index.js";
import { type DB, openDb } from "../src/db/db.js";
import {
  type Catalog,
  documentSchema,
  entitySchema,
  PaperlessClient,
  type PaperlessDocument,
} from "../src/paperless/client.js";
import { setAutomatic } from "../src/pipeline/archive.js";
import type { Context } from "../src/pipeline/context.js";
import { DecisionClient, type DecisionQuestion } from "../src/providers/decisions.js";
import { LlmClient } from "../src/providers/llm.js";

export const respond = (body: unknown, status = 200) =>
  status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
export function testConfig(edit?: (config: Config) => void) {
  const { config } = parseConfig({
    paperless: { url: "http://paperless.test" },
    llm: {
      cloud: { baseUrl: "http://cloud.test/v1", model: "fixture", checkModel: "fixture-check" },
      local: { baseUrl: "http://local.test/v1", model: "fixture-local" },
    },
    decision: { url: "http://decision.test/v1/decisions", model: "google/gemini-decision-2" },
  });
  edit?.(config);
  return parseConfig(config);
}
export function document(id = 1, values: Partial<PaperlessDocument> = {}): PaperlessDocument {
  return documentSchema.parse({
    id,
    title: "",
    content:
      "Acme GmbH\nInvoice 12345\nDate 21.11.2026\nTotal 1.234,56 EUR\nVAT DE123456789\nContact billing@acme.test",
    added: "2026-11-21T10:00:00Z",
    modified: "2026-11-21T10:00:00Z",
    created: "2026-11-21",
    original_file_name: "scan.pdf",
    page_count: 2,
    mime_type: "application/pdf",
    tags: [10, 99],
    ...values,
  });
}
interface DecisionRequest {
  questions: Record<string, DecisionQuestion>;
}
interface LlmRequest {
  model: string;
  messages: { role: string; content: string; tool_calls?: unknown[] }[];
  tools?: { function: { name: string } }[];
  tool_choice?: "required" | { function: { name: string } };
  response_format: {
    json_schema: {
      name: string;
      schema: { properties: Record<string, { description?: string }> };
    };
  };
}
export type ToolUse = [name: string, input: unknown];
/** Lets tests name a field by its description instead of its position. */
function byKey(schema: LlmRequest["response_format"]["json_schema"]["schema"], given = {}) {
  const keys = Object.entries(schema.properties);
  return Object.fromEntries(
    Object.entries(given).map(([wanted, value]) => [
      keys.find(([key, { description }]) => key === wanted || description?.includes(wanted))?.[0] ??
        wanted,
      value,
    ]),
  );
}
export class Fixture {
  readonly db: DB = openDb(":memory:");
  readonly docs = new Map<number, PaperlessDocument>([[1, document()]]);
  readonly catalog: Catalog = {
    correspondents: [entitySchema.parse({ id: 1, name: "Acme GmbH", matching_algorithm: 0 })],
    document_types: [entitySchema.parse({ id: 2, name: "Invoice", matching_algorithm: 0 })],
    storage_paths: [],
    tags: [
      { id: 10, name: "ai:requested", matching_algorithm: 0 },
      { id: 11, name: "ai:review", matching_algorithm: 0 },
      { id: 12, name: "ai:failed", matching_algorithm: 0 },
      { id: 20, name: "finance", matching_algorithm: 0 },
      { id: 99, name: "human-tag", matching_algorithm: 0 },
    ],
    custom_fields: [
      { id: 101, name: "total", data_type: "monetary" },
      { id: 102, name: "invoice_date", data_type: "date" },
      { id: 103, name: "invoice_number", data_type: "string" },
      { id: 104, name: "paid", data_type: "boolean" },
      {
        id: 105,
        name: "category",
        data_type: "select",
        extra_data: { select_options: [{ id: "option-a", label: "A" }] },
      },
    ],
  };
  readonly trash = new Map<number, PaperlessDocument>();
  readonly calls: { url: URL; method: string; body: unknown }[] = [];
  readonly pendingTasks = new Map<string, () => void>();
  private nextTaskId = 1;
  fail?: (url: URL, init: RequestInit) => Response | undefined;
  /** Answers one question of the decision model: how sure it is of yes, or of which option. */
  decide: (question: DecisionQuestion) => number | [option: string, confidence?: number] = (
    question,
  ) => {
    if (question.type === "choice") return [Object.keys(question.criteria)[0] ?? ""];
    return question.instructions.startsWith("Does the tag") ? 0.01 : 0.99;
  };
  /** Answers of the language models by schema name. A string is sent as it is. */
  llm: Record<string, (input: Record<string, unknown>) => unknown> = {
    document_fields: () => ({}),
    field_check: () => ({}),
    document_type: () => ({ decision: "unclear", id: null, name: null }),
    document_link: () => ({ belong_together: true }),
  };
  /** Tool calls of one search for the sender, in order. The last one is repeated. */
  sender: (role: "normal" | "check", input: Record<string, unknown>) => ToolUse[] = () => [
    ["search_senders", { query: "Acme" }],
    ["answer", { decision: "existing", id: 1, name: null, quote: "Acme GmbH" }],
  ];
  pageSize = 100;
  readonly request: typeof fetch = vi.fn(async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    this.calls.push({ url, method, body });
    const failure = this.fail?.(url, init);
    if (failure) return failure;
    if (url.host === "decision.test") return respond(this.answerDecisions(body as DecisionRequest));
    if (url.host === "cloud.test" || url.host === "local.test")
      return respond(this.answerLlm(body as LlmRequest));
    if (url.host !== "paperless.test") throw new Error(`Unexpected mocked host ${url.host}`);
    const path = url.pathname.replace(/^\/api/, "");
    const list = (rows: unknown[]) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      const start = (page - 1) * this.pageSize;
      return respond({
        count: rows.length,
        next: start + this.pageSize < rows.length ? "http://untrusted.test/page" : null,
        results: rows.slice(start, start + this.pageSize),
      });
    };
    if (path === "/tasks/") {
      const taskId = url.searchParams.get("task_id") ?? "task-1";
      const finish = this.pendingTasks.get(taskId);
      if (finish) {
        finish();
        this.pendingTasks.delete(taskId);
      }
      return respond({
        count: 1,
        next: null,
        previous: null,
        results: [{ task_id: taskId, status: "success" }],
      });
    }
    if (path === "/documents/bulk_edit/") {
      const data = body as {
        documents: number[];
        method: string;
        parameters: { add_tags: number[]; remove_tags: number[] };
      };
      if (data.method !== "modify_tags") throw new Error("Expected delta tags");
      const taskId = `bulk-task-${this.nextTaskId++}`;
      this.pendingTasks.set(taskId, () => {
        for (const docId of data.documents) {
          const doc = this.docs.get(docId);
          if (!doc) throw new Error("Missing fixture doc");
          doc.tags = [
            ...new Set([
              ...doc.tags.filter((tag) => !data.parameters.remove_tags.includes(tag)),
              ...data.parameters.add_tags,
            ]),
          ];
        }
      });
      return respond({ result: "OK", task_id: taskId });
    }
    if (path === "/trash/") return list([...this.trash.values()]);
    if (path === "/documents/reprocess/") return respond({ result: "OK" });
    if (path === "/documents/") {
      let rows = [...this.docs.values()];
      const tags = url.searchParams.get("tags__id__all");
      if (tags) rows = rows.filter((doc) => doc.tags.includes(Number(tags)));
      const start = url.searchParams.get("content__istartswith");
      if (start) rows = rows.filter((doc) => doc.content.startsWith(start));
      const ids = url.searchParams.get("id__in")?.split(",").map(Number);
      if (ids) rows = rows.filter((doc) => ids.includes(doc.id));
      return list(rows);
    }
    const match = /^\/documents\/(\d+)\/(.*)$/.exec(path);
    if (match) {
      const docId = Number(match[1]),
        action = match[2];
      const doc = this.docs.get(docId);
      if (!doc) return respond({}, 404);
      if (!action) {
        if (method === "PATCH") Object.assign(doc, body);
        return respond(doc);
      }
    }
    const entity =
      /^\/(correspondents|tags|document_types|storage_paths|custom_fields)\/(?:(\d+)\/)?$/.exec(
        path,
      );
    if (entity) {
      const key = entity[1] as keyof Catalog,
        rows = this.catalog[key];
      if (method === "POST") {
        const added = entitySchema.parse({ id: 1000 + rows.length, ...(body as object) });
        rows.push(added);
        return respond(added);
      }
      return list(rows);
    }
    throw new Error(`Unexpected mock endpoint ${method} ${path}`);
  });
  private answerDecisions({ questions }: DecisionRequest) {
    const answer = (question: DecisionQuestion) => {
      const given = this.decide(question);
      return Array.isArray(given)
        ? { type: "choice", choice: given[0], confidence: given[1] ?? 0.99 }
        : { type: "noul", noul: given };
    };
    return {
      model: "google/gemini-decision-2",
      answers: Object.fromEntries(
        Object.entries(questions).map(([name, question]) => [name, answer(question)]),
      ),
      usage: { input_tokens: 100, output_tokens: 10, cost: 0.01 },
    };
  }
  /** Fills every field the test does not mention with the answer "not in the document". */
  private answerLlm(request: LlmRequest) {
    const { messages, response_format } = request;
    if (request.tools) return this.useTool(request);
    const { name, schema } = response_format.json_schema;
    const given = this.llm[name]?.(JSON.parse(messages[1]?.content ?? "{}"));
    const absent = (key: string) => {
      if (key === "title") return null;
      return { value: null, quote: null };
    };
    const content =
      typeof given === "string"
        ? given
        : JSON.stringify({
            ...Object.fromEntries(Object.keys(schema.properties).map((key) => [key, absent(key)])),
            ...byKey(schema, given as Record<string, unknown>),
          });
    return {
      choices: [{ finish_reason: "stop", message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 30 },
    };
  }
  private useTool({ model, messages }: LlmRequest) {
    const uses = this.sender(
      model.endsWith("check") ? "check" : "normal",
      JSON.parse(messages[1]?.content ?? "{}"),
    );
    const round = messages.filter(({ role }) => role === "assistant").length;
    const use = uses[Math.min(round, uses.length - 1)];
    const tool_calls = use && [
      {
        id: `call-${round}`,
        type: "function",
        function: { name: use[0], arguments: JSON.stringify(use[1]) },
      },
    ];
    return { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls } }] };
  }
  readonly ctx: Context;
  constructor(edit?: (config: Config) => void) {
    const loaded = testConfig(edit);
    this.ctx = {
      ...loaded,
      db: this.db,
      paperless: new PaperlessClient(loaded.config.paperless, "fixture-token", this.request),
      decisions: new DecisionClient(loaded.config.decision, "fixture-decision", this.request),
      llm: new LlmClient(loaded.config.llm, { llmApiKey: "fixture-llm" }, this.request),
    };
    this.newSince("2026-01-01T00:00:00Z");
    setAutomatic(this.ctx, true);
  }
  /** Documents from before this moment are old, so Mistral has to read them again. */
  newSince(time: string) {
    this.db.prepare("INSERT OR REPLACE INTO service_state VALUES('new_since',?)").run(time);
  }
  /** Requests to the language model for one answer or tool loop. */
  asked(name: string) {
    return this.providerCalls("cloud.test")
      .map(({ body }) => body as LlmRequest)
      .filter(
        ({ response_format, tools }) =>
          (tools ? "sender" : response_format.json_schema.name) === name,
      );
  }
  providerCalls(host: string) {
    return this.calls.filter((call) => call.url.host === host);
  }
  close() {
    this.db.close();
  }
}
