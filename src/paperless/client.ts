import { z } from "zod";
import type { Config } from "../config/index.js";
import type { EntityKind } from "../db/store.js";
import { endpoint, fetchJson, HttpError } from "../util.js";

export const customValueSchema = z.object({ field: z.number().int(), value: z.unknown() });
export const documentSchema = z
  .object({
    id: z.number().int(),
    title: z.string().default(""),
    content: z.string().default(""),
    added: z.string(),
    modified: z.string().optional(),
    created: z.string().nullable().optional(),
    correspondent: z.number().int().nullable().default(null),
    document_type: z.number().int().nullable().default(null),
    storage_path: z.number().int().nullable().default(null),
    tags: z.array(z.number().int()).default([]),
    custom_fields: z.array(customValueSchema).default([]),
    page_count: z.number().int().positive().nullable().optional(),
    original_file_name: z.string().nullable().optional(),
    mime_type: z.string().nullable().optional(),
  })
  .passthrough();
export const entitySchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    matching_algorithm: z.number().optional(),
    match: z.string().optional(),
    path: z.string().optional(),
    is_inbox_tag: z.boolean().optional(),
    document_count: z.number().int().optional(),
    data_type: z.string().optional(),
    extra_data: z
      .object({
        select_options: z
          .array(
            z.object({
              id: z.union([z.string(), z.number()]),
              label: z.string(),
            }),
          )
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();
export type PaperlessDocument = z.infer<typeof documentSchema>;
export type Entity = z.infer<typeof entitySchema>;
export interface Catalog {
  correspondents: Entity[];
  tags: Entity[];
  document_types: Entity[];
  storage_paths: Entity[];
  custom_fields: Entity[];
}
export type DocumentPatch = {
  title?: string;
  correspondent?: number | null;
  document_type?: number | null;
  storage_path?: number | null;
  created?: string;
  custom_fields?: z.infer<typeof customValueSchema>[];
};
const entityPath = (kind: EntityKind) =>
  kind === "document_type"
    ? "document_types"
    : kind === "correspondent"
      ? "correspondents"
      : "tags";
const pageSchema = <T extends z.ZodType>(schema: T) =>
  z
    .object({
      count: z.number().int(),
      next: z.string().nullable(),
      results: z.array(schema),
    })
    .passthrough();

export class PaperlessClient {
  private readonly api: string;
  private writes: Promise<unknown> = Promise.resolve();
  constructor(
    readonly config: Config["paperless"],
    private readonly token: string,
    private readonly request: typeof fetch = fetch,
    private readonly sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ) {
    this.api = `${config.url.replace(/\/$/, "").replace(/\/api$/, "")}/api`;
  }
  private async call(
    path: string,
    method = "GET",
    body?: unknown,
    query?: Record<string, string | number>,
  ) {
    const url = new URL(endpoint(this.api, path));
    for (const [key, value] of Object.entries(query ?? {}))
      url.searchParams.set(key, String(value));
    return fetchJson(
      this.request,
      url,
      {
        method,
        headers: {
          Authorization: `Token ${this.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      },
      "Paperless",
    );
  }
  private async all<T extends z.ZodType>(
    path: string,
    schema: T,
    query: Record<string, string | number> = {},
  ): Promise<z.infer<T>[]> {
    const result: z.infer<T>[] = [];
    let page = 1;
    for (;;) {
      const response = pageSchema(schema).parse(
        await this.call(path, "GET", undefined, { page_size: 100, ...query, page }),
      );
      result.push(...response.results);
      if (!response.next) return result;
      if (++page > 100_000) throw new Error("Paperless pagination exceeded safety limit");
      // Never follow an untrusted pagination URL with the API token.
    }
  }
  /**
   * Custom fields are written as a whole list, so a read and the write based on it must not
   * interleave with another one. The worker, the link job and the web server share this client.
   */
  exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writes.then(action);
    this.writes = result.catch(() => {});
    return result;
  }
  listDocuments(query: Record<string, string | number> = {}) {
    return this.all("/documents/", documentSchema, query);
  }
  /** Every document with just enough to list it. */
  listOverview() {
    return this.listDocuments({
      page_size: 1000,
      fields: "id,title,added,correspondent,document_type",
    });
  }
  /** The beginning of the text is enough to see whether there is any. */
  async listByIds(ids: number[]) {
    const documents: PaperlessDocument[] = [];
    for (let start = 0; start < ids.length; start += 100)
      documents.push(
        ...(await this.listDocuments({
          id__in: ids.slice(start, start + 100).join(","),
          truncate_content: "true",
        })),
      );
    return documents;
  }
  /** Deleted documents that can still be restored. */
  async listTrash() {
    return (await this.all("/trash/", documentSchema)).map(({ id }) => id);
  }
  /** Queues another OCR attempt. The answer does not say whether the attempt succeeds. */
  async reprocess(id: number) {
    await this.call("/documents/reprocess/", "POST", { documents: [id], remote_ocr: true });
  }
  async setText(id: number, content: string) {
    await this.call(`/documents/${id}/`, "PATCH", { content });
  }
  async getDocument(id: number) {
    return documentSchema.parse(await this.call(`/documents/${id}/`));
  }
  /** Undefined for a document that does not exist any more. */
  async findDocument(id: number) {
    try {
      return await this.getDocument(id);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return;
      throw error;
    }
  }
  async pollTask(taskId: string, timeoutMs = 120_000) {
    const taskSchema = z
      .object({
        task_id: z.string(),
        status: z.string(),
        related_document: z.union([z.number(), z.string()]).nullable().optional(),
      })
      .passthrough();
    const responseSchema = z.union([
      z.array(taskSchema),
      z.object({ results: z.array(taskSchema) }).passthrough(),
    ]);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const parsed = responseSchema.parse(
        await this.call("/tasks/", "GET", undefined, { task_id: taskId }),
      );
      const tasks = Array.isArray(parsed) ? parsed : parsed.results;
      const task = tasks.find((entry) => entry.task_id === taskId);
      const status = task?.status.toLowerCase();
      if (status === "success") return task;
      if (status === "failure" || status === "revoked") throw new Error("Paperless task failed");
      await this.sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
    }
    throw new Error("Paperless task timeout");
  }
  async modifyTags(docId: number, add: number[], remove: number[]) {
    const response = await this.call("/documents/bulk_edit/", "POST", {
      documents: [docId],
      method: "modify_tags",
      parameters: {
        add_tags: [...new Set(add)],
        remove_tags: [...new Set(remove)].filter((tag) => !add.includes(tag)),
      },
    });
    const task = z.object({ task_id: z.string() }).passthrough().safeParse(response);
    if (task.success) await this.pollTask(task.data.task_id);
    return response;
  }
  async patchDocument(docId: number, patch: DocumentPatch) {
    // Tag mutation belongs exclusively to modifyTags.
    if ("tags" in patch || "content" in patch) throw new Error("Unsupported scalar metadata patch");
    return documentSchema.parse(await this.call(`/documents/${docId}/`, "PATCH", patch));
  }
  listEntities(kind: EntityKind) {
    return this.all(`/${entityPath(kind)}/`, entitySchema);
  }
  async catalog(): Promise<Catalog> {
    const [correspondents, tags, document_types, storage_paths, custom_fields] = await Promise.all([
      this.listEntities("correspondent"),
      this.listEntities("tag"),
      this.listEntities("document_type"),
      this.all("/storage_paths/", entitySchema),
      this.all("/custom_fields/", entitySchema),
    ]);
    return { correspondents, tags, document_types, storage_paths, custom_fields };
  }
  async createEntity(kind: EntityKind, name: string) {
    return entitySchema.parse(
      await this.call(`/${entityPath(kind)}/`, "POST", { name, matching_algorithm: 0 }),
    );
  }
  async findCompetingNativeMatchers() {
    const catalog = await this.catalog();
    return [
      ...catalog.correspondents,
      ...catalog.tags,
      ...catalog.document_types,
      ...catalog.storage_paths,
    ].filter(
      (entity) => entity.matching_algorithm !== undefined && entity.matching_algorithm !== 0,
    );
  }
}
