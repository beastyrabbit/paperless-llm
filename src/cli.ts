import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config/index.js";
import { openDb } from "./db/db.js";
import { LinkJob, linkDocuments } from "./links/job.js";
import { PaperlessClient } from "./paperless/client.js";
import type { Context } from "./pipeline/context.js";
import { classify } from "./pipeline/layer2Classify.js";
import { shortlist } from "./pipeline/shortlist.js";
import { Worker } from "./pipeline/worker.js";
import { JevClient } from "./providers/jev.js";
import { LlmClient } from "./providers/llm.js";
import { json, parseJson } from "./util.js";
import { createApp } from "./web/server.js";

export function createContext(): Context {
  const loaded = loadConfig();
  const db = openDb(process.env.PAPERLESS_LLM_DB ?? "./data/paperless.db");
  const { config, secrets } = loaded;
  return {
    ...loaded,
    db,
    paperless: new PaperlessClient(config.paperless, secrets.paperlessToken ?? ""),
    jev: new JevClient(config.jev, secrets.jevApiKey ?? ""),
    llm: new LlmClient(config.llm, secrets),
  };
}
export async function calibrate(ctx: Context) {
  const jevUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  ctx = {
    ...ctx,
    jev: ctx.jev.withAccounting((usage) => {
      jevUsage.calls++;
      jevUsage.inputTokens += usage.input_tokens;
      jevUsage.outputTokens += usage.output_tokens;
    }),
  };
  const catalog = await ctx.paperless.catalog(),
    docs = await ctx.paperless.listDocuments();
  const report: Record<
    string,
    { total: number; matched: number; accepted: number; shortlistHits?: number }
  > = {};
  for (const doc of docs) {
    // Ask for the type even where Paperless has one: that is the comparison.
    const layer2 = await classify(ctx, { ...doc, document_type: null }, catalog);
    for (const kind of ["correspondent", "document_type"] as const) {
      if (doc[kind] === null) continue;
      const entities = kind === "correspondent" ? catalog.correspondents : catalog.document_types;
      const field = layer2.fields.find((entry) => entry.field === kind);
      report[kind] ??= { total: 0, matched: 0, accepted: 0, shortlistHits: 0 };
      const row = report[kind];
      row.total++;
      if (field?.passed) row.accepted++;
      if (field?.passed && field.value === doc[kind]) row.matched++;
      if (
        shortlist(doc.content, entities, ctx.config.jev.shortlistLimit).entities.some(
          (entry) => entry.id === doc[kind],
        )
      )
        row.shortlistHits = (row.shortlistHits ?? 0) + 1;
    }
    for (const field of layer2.fields.filter((entry) =>
      /^(tag:|custom:|storage_path$)/.test(entry.field),
    )) {
      const expected = field.field.startsWith("tag:")
        ? doc.tags.includes(Number(field.checks?.tagId))
        : field.field === "storage_path"
          ? (doc.storage_path ?? undefined)
          : doc.custom_fields.find((entry) => entry.field === field.checks?.customFieldId)?.value;
      if (expected === undefined) continue;
      report[field.field] ??= { total: 0, matched: 0, accepted: 0 };
      const row = report[field.field] ?? { total: 0, matched: 0, accepted: 0 };
      row.total++;
      if (field.passed) row.accepted++;
      if (field.passed && field.value === expected) row.matched++;
    }
  }
  return {
    documents: docs.length,
    jevUsage,
    fields: Object.fromEntries(
      Object.entries(report).map(([field, row]) => [
        field,
        {
          ...row,
          precisionAgainstExistingMetadata: row.accepted ? row.matched / row.accepted : null,
          ...(row.shortlistHits === undefined
            ? {}
            : { shortlistRecall: row.total ? row.shortlistHits / row.total : null }),
        },
      ]),
    ),
  };
}
export async function runCommand(args: string[], ctx: Context): Promise<unknown> {
  const command = args[0] ?? "serve";
  if (command === "calibrate") return calibrate(ctx);
  if (command === "links") {
    if (args.includes("--dry-run")) return linkDocuments(ctx, true);
    const job = await new LinkJob(ctx).runNow();
    if (job?.state !== "done") throw new Error(job?.last_error ?? "The link run failed");
    return parseJson<unknown>(job.response_json, {});
  }
  if (command !== "serve") throw new Error(`Unknown command: ${command}`);
  const worker = new Worker(ctx);
  const links = new LinkJob(ctx);
  const app = createApp(ctx, ctx.secrets);
  const server = serve({
    fetch: app.fetch,
    port: ctx.config.server.port,
    hostname: ctx.config.server.host,
  });
  if (ctx.config.polling.enabled)
    void worker.start().catch(() => {
      console.error("Worker initialization failed");
      process.exitCode = 1;
      server.close();
    });
  if (ctx.config.documentLinks.enabled) void links.start();
  let shutdown: Promise<void> | undefined;
  const onSignal = () => {
    void stop();
  };
  const stop = () => {
    shutdown ??= (async () => {
      await Promise.all([
        worker.stop(),
        links.stop(),
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
      ]);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      ctx.db.close();
    })();
    return shutdown;
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return { serving: true, stop };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let ctx: Context | undefined;
  try {
    ctx = createContext();
    const result = await runCommand(process.argv.slice(2), ctx);
    if ((process.argv[2] ?? "serve") !== "serve") {
      console.log(json(result));
      ctx.db.close();
    }
  } catch {
    console.error("Command failed. Check configuration and service connectivity.");
    ctx?.db.close();
    process.exitCode = 1;
  }
}
