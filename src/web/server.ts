import { Hono, type Context as HttpContext } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { Secrets } from "../config/index.js";
import { type Change, enqueue, getJob } from "../db/store.js";
import { legalResponse } from "../legal/render.js";
import {
  acceptProposal,
  approveReview,
  chooseEntity,
  heldChanges,
  rejectProposal,
  rejectReview,
} from "../pipeline/apply.js";
import {
  currentBatch,
  findDocuments,
  startBackfill,
  stopBackfill,
  syncArchive,
} from "../pipeline/archive.js";
import type { Context } from "../pipeline/context.js";
import { finishWithoutText } from "../pipeline/ocrQueue.js";
import { retryJob } from "../pipeline/worker.js";
import { health, id as newId } from "../util.js";
import { serveAssets } from "./assets.js";
import { guard } from "./guard.js";
import {
  finishedToday,
  historyRows,
  linkRuns,
  ocrTrouble,
  openWork,
  reviewData,
  runningJobs,
  shellData,
} from "./model.js";
import { HistoryPage, isStanding } from "./views/history.js";
import { ErrorPage, type notices, type Page } from "./views/layout.js";
import { OverviewPage } from "./views/overview.js";
import { ReviewPage } from "./views/review.js";
import { type ServiceState, SettingsPage } from "./views/settings.js";

const positiveId = z.coerce.number().int().positive();
const uuid = z.uuid();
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
  const trouble = ocrTrouble(ctx);
  const local = llm.defaultProvider === "local";
  const mistral = trouble && { ok: false, since: trouble.since };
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
      task: "liest jedes Dokument beim Import in Paperless",
      model: "mistral-ocr-latest",
      health: mistral,
    },
    {
      name: "Auswahlmodell",
      task: "wählt Typ, Absender, Tags, Speicherpfad und Auswahlfelder",
      model: decision.model,
      key: Boolean(secrets.decisionApiKey),
      health: health.get("Decision"),
    },
    {
      name: "Lesemodell",
      task: "prüft neue Namen, liest Titel, Datum und die übrigen Felder",
      model: llm[llm.defaultProvider].model,
      key: local || Boolean(secrets.llmApiKey),
      health: health.get("LLM"),
    },
  ];
}
const pageOf = (path: string): Page => {
  if (path.startsWith("/pruefen")) return "pruefen";
  if (path.startsWith("/verlauf")) return "verlauf";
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
      return c.redirect(`${target}?meldung=${notice}`, 303);
    });
  const html = (c: HttpContext, page: unknown) => c.html(`<!doctype html>${page}`);
  const notice = (c: HttpContext) => c.req.query("meldung");
  const job = (c: HttpContext) => {
    const found = getJob(ctx.db, uuid.parse(c.req.param("id")));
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
  app.get("/privacy", () => legalResponse("en", "privacy"));
  app.get("/datenschutz", () => legalResponse("de", "privacy"));
  app.get("/impressum", () => legalResponse("de", "notice"));
  app.get("/legal-notice", () => legalResponse("en", "notice"));
  serveAssets(app);

  app.get("/", async (c) => {
    let unavailable = false;
    await syncArchive(ctx).catch(() => {
      unavailable = true;
    });
    const recent = findDocuments(ctx, { standing: "fertig", limit: 5 });
    const [active] = runningJobs(ctx);
    const running = active ? findDocuments(ctx, { id: active.doc_id, limit: 1 }) : [];
    return html(
      c,
      OverviewPage({
        notice: notice(c),
        data: {
          shell: shellData(ctx, unavailable),
          work: openWork(ctx),
          batch: currentBatch(ctx),
          running: active && historyRows(ctx, running)[0],
          recent: historyRows(ctx, recent),
          link: linkRuns(ctx, 1)[0],
          links: ctx.config.documentLinks,
          trouble: ocrTrouble(ctx),
          services: services(ctx, secrets),
          polling: ctx.config.polling.enabled,
        },
      }),
    );
  });
  app.get("/pruefen", async (c) =>
    html(c, ReviewPage({ data: await reviewData(ctx), notice: notice(c) })),
  );
  app.get("/verlauf", (c) => {
    const standing = c.req.query("stand") ?? "";
    const filter = {
      standing: isStanding(standing) ? standing : undefined,
      query: (c.req.query("q") ?? "").slice(0, 200),
      limit: z.coerce.number().int().min(1).max(5000).catch(50).parse(c.req.query("anzahl")),
    };
    return html(
      c,
      HistoryPage({
        notice: notice(c),
        data: {
          shell: shellData(ctx),
          rows: historyRows(ctx, findDocuments(ctx, filter)),
          runs: linkRuns(ctx, 5),
          today: finishedToday(ctx),
          filter,
        },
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
      }),
    );
  });

  act("/pruefen/namen/:id", async (c) => {
    const form = await c.req.formData();
    const id = uuid.parse(c.req.param("id"));
    const choice = z.string().min(1).parse(form.get("wahl"));
    const status = ctx.db.prepare("SELECT status FROM proposals WHERE id=?").pluck().get(id);
    if (status !== "pending")
      throw new ActionError(409, "Über diesen Namen ist schon entschieden worden.");
    if (choice === "leer") await rejectProposal(ctx, id);
    else {
      const picked = choice === "anderer" ? form.get("eintrag") : choice;
      await acceptProposal(ctx, id, choice === "neu" ? undefined : positiveId.parse(picked));
    }
    return ["/pruefen", "gespeichert"];
  });
  act("/pruefen/dokumente/:id", async (c) => {
    const docId = positiveId.parse(c.req.param("id"));
    const form = await c.req.formData();
    const held = heldChanges(ctx, docId);
    const choiceFor = (change: Change) => {
      const choice = form.get(`wahl-${change.id}`);
      const picked = form.get(`eintrag-${change.id}`);
      if (picked === null) return choice;
      if (choice === "uebernehmen" && !picked)
        throw new ActionError(400, "Wähle erst einen Eintrag aus der Liste.");
      // Picking another entry than the proposed one is a decision by itself.
      const other = picked !== "" && picked !== change.proposed_value_json;
      return choice === "offen" && other ? "uebernehmen" : choice;
    };
    const chosen = (choice: string) =>
      held.filter((change) => choiceFor(change) === choice).map(({ id }) => id);
    const accepted = chosen("uebernehmen");
    const rejected = chosen("verwerfen");
    if (!accepted.length && !rejected.length)
      throw new ActionError(
        400,
        "Du hast noch nichts entschieden. Wähle bei mindestens einem Feld.",
      );
    for (const change of held.filter(({ id }) => accepted.includes(id))) {
      const picked = form.get(`eintrag-${change.id}`);
      if (picked) await chooseEntity(ctx, change, positiveId.parse(picked));
    }
    if (rejected.length) await rejectReview(ctx, docId, rejected);
    if (!accepted.length) return ["/pruefen", "gespeichert"];
    const { conflicts } = await approveReview(ctx, docId, accepted);
    return ["/pruefen", conflicts.length ? "teilweise" : "gespeichert"];
  });
  act("/pruefen/verknuepfungen/:id", async (c) => {
    const id = uuid.parse(c.req.param("id"));
    const choice = z.enum(["ja", "nein"]).parse((await c.req.formData()).get("wahl"));
    const change = ctx.db
      .prepare(
        "SELECT * FROM changes WHERE id=? AND status IN ('staged','failed') AND field_name LIKE 'link:%'",
      )
      .get(id) as Change | undefined;
    if (!change) throw new ActionError(409, "Über dieses Paar ist schon entschieden worden.");
    if (choice === "nein") await rejectReview(ctx, Number(change.doc_id), [id]);
    else await approveReview(ctx, Number(change.doc_id), [id]);
    return ["/pruefen", "gespeichert"];
  });
  act("/verlauf/:id/erneut", async (c) => {
    const found = job(c);
    if (!["failed", "retry_wait"].includes(found.state))
      throw new ActionError(409, "Dieser Lauf braucht keinen neuen Versuch.");
    retryJob(ctx, found.id);
    return ["/verlauf", "versuch"];
  });
  act("/verlauf/:id/ohne-text", async (c) => {
    const found = job(c);
    if (found.stage !== "ocr" || found.state !== "failed")
      throw new ActionError(409, "Dieses Dokument wartet nicht auf eine Entscheidung.");
    await finishWithoutText(ctx, found);
    return ["/verlauf", "abgeschlossen"];
  });
  act("/altbestand/starten", async (c) => {
    const size = positiveId.max(100_000).parse((await c.req.formData()).get("anzahl"));
    if ((currentBatch(ctx)?.open ?? 0) > 0)
      throw new ActionError(409, "Es läuft schon ein Stapel.");
    startBackfill(ctx, size);
    return ["/", "stapel"];
  });
  act("/altbestand/anhalten", async () => {
    stopBackfill(ctx);
    return ["/", "gestoppt"];
  });
  act("/verknuepfung/lauf", async () => {
    if (!ctx.config.documentLinks.enabled)
      throw new ActionError(409, "Die Verknüpfung ist in der Konfiguration ausgeschaltet.");
    const [last] = linkRuns(ctx, 1);
    if (!last || !["queued", "running"].includes(last.job.state))
      enqueue(ctx.db, 0, "links", `links:${newId()}`, ctx.configHash);
    return ["/", "lauf"];
  });
  return app;
}
