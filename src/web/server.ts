import { Hono, type Context as HttpContext } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { Secrets } from "../config/index.js";
import { enqueue, getJob } from "../db/store.js";
import {
  currentBatch,
  processOne,
  type Standing,
  setAutomatic,
  startBackfill,
  stopBackfill,
  syncArchive,
} from "../pipeline/archive.js";
import type { Context } from "../pipeline/context.js";
import { retryJob } from "../pipeline/worker.js";
import { health, id as newId } from "../util.js";
import { serveAssets } from "./assets.js";
import { guard } from "./guard.js";
import {
  finishedToday,
  linkRuns,
  ocrTroubleSince,
  overviewData,
  runsOf,
  shellData,
  writtenValues,
} from "./model.js";
import { DocumentPage } from "./views/document.js";
import { FlowPage } from "./views/flow.js";
import { ErrorPage, type notices, type Page } from "./views/layout.js";
import { OverviewPage } from "./views/overview.js";
import { type ServiceState, SettingsPage } from "./views/settings.js";

const positiveId = z.coerce.number().int().positive();
class ActionError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    message: string,
  ) {
    super(message);
  }
}
type Notice = Extract<keyof typeof notices, string>;
type Action = (c: HttpContext) => Promise<[path: string, notice: Notice]>;

function services(ctx: Context, secrets: Secrets): ServiceState[] {
  const { decision, llm } = ctx.config;
  const trouble = ocrTroubleSince(ctx);
  const local = llm.defaultProvider === "local";
  const mistral = trouble ? { ok: false, since: trouble } : undefined;
  return [
    {
      name: "Paperless",
      task: "Archiv, Ziel aller Einträge",
      model: "Paperless-ngx",
      key: Boolean(secrets.paperlessToken),
      health: health.get("Paperless"),
    },
    {
      name: "Mistral OCR",
      task: "liest den Text jedes Dokuments",
      model: "mistral-ocr-latest",
      health: mistral,
    },
    {
      name: "Auswahlmodell",
      task: "wählt Typ, Tags, Speicherpfad und Auswahlfelder",
      model: decision.model,
      key: Boolean(secrets.decisionApiKey),
      health: health.get("Decision"),
    },
    {
      name: "Lesemodell",
      task: "sucht den Absender, liest Titel, Datum und die übrigen Felder",
      model: llm[llm.defaultProvider].model,
      key: local || Boolean(secrets.llmApiKey),
      health: health.get("LLM"),
    },
    {
      name: "Prüfmodell",
      task: "entscheidet über neue Typen und Absender, Korrekturen und Zweifelsfälle",
      model: llm[llm.defaultProvider].checkModel ?? llm[llm.defaultProvider].model,
      key: local || Boolean(secrets.llmApiKey),
      health: health.get("LLM"),
    },
  ];
}
const pageOf = (path: string): Page => {
  if (/^\/(?:ablauf|dokumente|laeufe)/.test(path)) return "ablauf";
  return path.startsWith("/einstellungen") ? "einstellungen" : "uebersicht";
};
function describe(error: unknown): { status: ContentfulStatusCode; message: string } {
  if (error instanceof ActionError) return { status: error.status, message: error.message };
  if (error instanceof z.ZodError)
    return { status: 400, message: "Die Angaben waren unvollständig. Bitte wähle noch einmal." };
  return {
    status: 502,
    message:
      "Das hat nicht geklappt, vermutlich antwortet Paperless nicht. Ein Teil kann schon geschrieben sein. Der Dienst prüft das beim nächsten Speichern.",
  };
}

export function createApp(ctx: Context, secrets: Secrets = {}) {
  const app = new Hono();
  let mutations: Promise<unknown> = Promise.resolve();
  /** One action at a time, so that two clicks cannot decide the same thing twice. */
  const serialize = <T>(action: () => Promise<T>): Promise<T> => {
    const result = mutations.then(action);
    mutations = result.catch(() => {});
    return result;
  };
  const act = (path: string, action: Action) =>
    app.post(path, async (c) => {
      const [target, notice] = await serialize(() => action(c));
      return c.redirect(`${target}${target.includes("?") ? "&" : "?"}meldung=${notice}`, 303);
    });
  const html = (c: HttpContext, page: unknown) => c.html(`<!doctype html>${page}`);
  const notice = (c: HttpContext) => c.req.query("meldung");
  const job = (c: HttpContext) => {
    const found = getJob(ctx.db, c.req.param("id") ?? "");
    if (!found) throw new ActionError(404, "Diesen Lauf gibt es nicht mehr.");
    return found;
  };

  app.use("*", guard(ctx.config.server));
  app.notFound((c) => c.text("Not found", 404));
  app.onError((error, c) => {
    const { status, message } = describe(error);
    const page = ErrorPage({ active: pageOf(c.req.path), shell: shellData(ctx), message });
    return c.html(`<!doctype html>${page}`, status);
  });
  app.get("/health", (c) => {
    ctx.db.prepare("SELECT 1").get();
    return c.json({ status: "ok" });
  });
  for (const path of ["/version", "/api/version"])
    app.get(path, (c) =>
      c.json({
        version: process.env.APP_VERSION ?? "0.1.0",
        revision: process.env.APP_REVISION ?? "dev",
      }),
    );
  serveAssets(app);

  app.get("/", async (c) => {
    let unavailable = false;
    await syncArchive(ctx).catch(() => {
      unavailable = true;
    });
    return html(
      c,
      OverviewPage({
        notice: notice(c),
        data: overviewData(ctx, unavailable),
        batch: currentBatch(ctx),
        polling: ctx.config.polling.enabled,
        down: services(ctx, secrets)
          .filter(({ health: state }) => state?.ok === false)
          .map(({ name }) => name),
      }),
    );
  });
  app.get("/ablauf", (c) => {
    const query = (c.req.query("q") ?? "").trim().slice(0, 200);
    const limit = z.coerce.number().int().min(1).max(5000).catch(50).parse(c.req.query("anzahl"));
    const open = c.req.query("stand") === "offen";
    // Each group has its own limit, so that a long one cannot hide the others.
    const groups: Standing[][] = open
      ? [["offen"]]
      : [
          ["fehler"],
          ["laeuft", "liest"],
          ["wartet"],
          ["fertig"],
          ...(query ? [["offen"] as Standing[]] : []),
        ];
    const lists = groups.map((standings) => runsOf(ctx, { standings, query, limit }));
    return html(
      c,
      FlowPage({
        notice: notice(c),
        data: {
          shell: shellData(ctx),
          runs: lists.flat(),
          more: lists.some(({ length }) => length >= limit),
          today: finishedToday(ctx),
          filter: { open, query, limit },
        },
      }),
    );
  });
  app.get("/dokumente/:id", (c) => {
    const docId = positiveId.parse(c.req.param("id"));
    const [run] = runsOf(ctx, { id: docId, limit: 1 });
    if (!run) throw new ActionError(404, `Dokument ${docId} gibt es in Paperless nicht.`);
    return html(
      c,
      DocumentPage({
        notice: notice(c),
        data: { shell: shellData(ctx), run, written: writtenValues(ctx, run) },
      }),
    );
  });
  app.get("/einstellungen", async (c) => {
    const catalog = await ctx.paperless.catalog().catch(() => undefined);
    return html(
      c,
      SettingsPage({
        config: ctx.config,
        catalog,
        shell: shellData(ctx, !catalog),
        services: services(ctx, secrets),
        runs: linkRuns(ctx, 5),
        notice: notice(c),
      }),
    );
  });

  const processDocument = (docId: number): [string, Notice] => {
    if (!processOne(ctx, docId))
      throw new ActionError(
        409,
        `Dokument ${docId} gibt es in Paperless nicht, oder es ist schon in Arbeit.`,
      );
    return [`/dokumente/${docId}`, "dokument"];
  };
  act("/dokumente/:id/bearbeiten", async (c) =>
    processDocument(positiveId.parse(c.req.param("id"))),
  );
  act("/dokumente/bearbeiten", async (c) => {
    const entry = z.string().parse((await c.req.formData()).get("nummer"));
    // The address of a document in Paperless works as well.
    const number = /^\s*(\d+)\s*$/.exec(entry) ?? /\/documents\/(\d+)/.exec(entry);
    if (!number) throw new ActionError(400, "Gib die Nummer des Dokuments aus Paperless ein.");
    await syncArchive(ctx, 0);
    return processDocument(positiveId.parse(number[1]));
  });
  act("/laeufe/:id/erneut", async (c) => {
    const found = job(c);
    if (!["failed", "retry_wait"].includes(found.state))
      throw new ActionError(409, "Dieser Lauf braucht keinen neuen Versuch.");
    retryJob(ctx, found.id);
    return [`/dokumente/${found.doc_id}`, "versuch"];
  });
  act("/offene/starten", async (c) => {
    const size = positiveId.max(100_000).parse((await c.req.formData()).get("anzahl"));
    if ((currentBatch(ctx)?.open ?? 0) > 0)
      throw new ActionError(
        409,
        "Es läuft schon etwas. Warte, bis es fertig ist, oder halte es an.",
      );
    startBackfill(ctx, size);
    return ["/", "stapel"];
  });
  act("/offene/anhalten", async () => {
    stopBackfill(ctx);
    return ["/", "gestoppt"];
  });
  act("/automatik", async (c) => {
    const on = z.enum(["ja", "nein"]).parse((await c.req.formData()).get("an")) === "ja";
    setAutomatic(ctx, on);
    return ["/", on ? "an" : "aus"];
  });
  act("/verknuepfung/lauf", async () => {
    if (!ctx.config.documentLinks.enabled)
      throw new ActionError(409, "Die Verknüpfung ist in der Konfiguration ausgeschaltet.");
    const [last] = linkRuns(ctx, 1);
    if (!last || !["queued", "running"].includes(last.job.state))
      enqueue(ctx.db, 0, "links", `links:${newId()}`, ctx.configHash);
    return ["/einstellungen", "lauf"];
  });
  return app;
}
