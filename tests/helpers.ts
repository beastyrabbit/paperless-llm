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
import type { Context } from "../src/pipeline/context.js";
import { JevClient, type JevQuestion } from "../src/providers/jev.js";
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
      cloud: { baseUrl: "http://cloud.test/v1", model: "fixture" },
      local: { baseUrl: "http://local.test/v1", model: "fixture-local" },
    },
    jev: { apiBaseUrl: "http://jev.test/v1/systemone" },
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
    page_count: 2,
    tags: [10, 99],
    ...values,
  });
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
  readonly calls: { url: URL; method: string; body: unknown }[] = [];
  readonly pendingTasks = new Map<string, () => void>();
  private nextTaskId = 1;
  fail?: (url: URL, init: RequestInit) => Response | undefined;
  jev: (state: string, question: JevQuestion) => Record<string, unknown> = (_state, question) =>
    question.type === "noul"
      ? { type: "noul", noul: 0.999 }
      : {
          type: "choice",
          choice: Object.keys(question.criteria)[0],
          confidence: 0.99,
          probabilities: Object.fromEntries(
            Object.keys(question.criteria).map((key, index) => [key, index ? 0 : 1]),
          ),
        };
  completions: string[] = [JSON.stringify({ fields: [] })];
  pageSize = 100;
  readonly request: typeof fetch = vi.fn(async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    this.calls.push({ url, method, body });
    const failure = this.fail?.(url, init);
    if (failure) return failure;
    if (url.host === "jev.test") {
      const request = body as { state: string; questions: { result: JevQuestion } };
      return respond({
        model: "jev-latest",
        answers: { result: this.jev(request.state, request.questions.result) },
        usage: { input_tokens: 100, output_tokens: 10, cost: 0.01 },
      });
    }
    if (url.host === "cloud.test" || url.host === "local.test") {
      return respond({
        choices: [{ message: { content: this.completions.shift() ?? "{}" } }],
        usage: { prompt_tokens: 100, completion_tokens: 30 },
      });
    }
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
    if (path === "/documents/") {
      let rows = [...this.docs.values()];
      const tags = url.searchParams.get("tags__id__all");
      if (tags) rows = rows.filter((doc) => doc.tags.includes(Number(tags)));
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
  readonly ctx: Context;
  constructor(edit?: (config: Config) => void) {
    const loaded = testConfig(edit);
    this.ctx = {
      ...loaded,
      db: this.db,
      paperless: new PaperlessClient(loaded.config.paperless, "fixture-token", this.request),
      jev: new JevClient(loaded.config.jev, "fixture-jev", this.request),
      llm: new LlmClient(loaded.config.llm, { llmApiKey: "fixture-llm" }, this.request),
    };
  }
  providerCalls(host: string) {
    return this.calls.filter((call) => call.url.host === host);
  }
  close() {
    this.db.close();
  }
}
