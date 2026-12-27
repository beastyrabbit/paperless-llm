import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config/index.js";
import { openDb } from "./db/db.js";
import { LinkJob, linkDocuments } from "./links/job.js";
import { PaperlessClient } from "./paperless/client.js";
import { calibrate } from "./pipeline/calibrate.js";
import type { Context } from "./pipeline/context.js";
import { Worker } from "./pipeline/worker.js";
import { DecisionClient } from "./providers/decisions.js";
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
    decisions: new DecisionClient(config.decision, secrets.decisionApiKey ?? ""),
    llm: new LlmClient(config.llm, secrets),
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
  } catch (error) {
    // Without a context the configuration was refused. That message names keys, never secrets.
    console.error(
      ctx || !(error instanceof Error)
        ? "Command failed. Check configuration and service connectivity."
        : `Could not start: ${error.message}`,
    );
    ctx?.db.close();
    process.exitCode = 1;
  }
}
