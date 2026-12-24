import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/cli.js";
import { type Change, enqueue, getJob, type Job, updateJob } from "../src/db/store.js";
import { applyCandidates } from "../src/pipeline/apply.js";
import {
  countStandings,
  currentBatch,
  startBackfill,
  syncArchive,
} from "../src/pipeline/archive.js";
import { claim, Worker } from "../src/pipeline/worker.js";
import { createApp } from "../src/web/server.js";
import { explain, newText, previousText, valueText } from "../src/web/text.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
let app: ReturnType<typeof createApp>;
afterEach(() => {
  vi.unstubAllEnvs();
  fixture?.close();
});
type Edit = ConstructorParameters<typeof Fixture>[0];
function start(edit?: Edit, secrets = {}) {
  fixture = new Fixture(edit);
  app = createApp(fixture.ctx, secrets);
}
const page = async (path: string) => {
  const response = await app.request(path);
  return { status: response.status, html: await response.text() };
};
const post = (path: string, body: Record<string, string> = {}, headers = {}) =>
  app.request(path, {
    method: "POST",
    headers: { Origin: "http://localhost", ...headers },
    body: new URLSearchParams(body),
  });
const doc = (id = 1) => fixture.docs.get(id) as ReturnType<typeof document>;
const jobs = (stage = "metadata") =>
  fixture.db.prepare("SELECT * FROM jobs WHERE stage=? ORDER BY rowid").all(stage) as Job[];
/** An archive of old documents that Mistral has not read yet. */
function oldArchive(size: number) {
  start((config) => {
    config.polling.enabled = true;
  });
  fixture.newSince("2027-01-01T00:00:00Z");
  fixture.docs.clear();
  for (let id = 1; id <= size; id++)
    fixture.docs.set(id, document(id, { title: `Dokument ${id}`, tags: [99] }));
}

describe("access", () => {
  it.each([
    "GET",
    "POST",
  ])("refuses unknown hosts on %s without showing anything", async (method) => {
    start();
    const url = "http://evil.test/dokumente/1/bearbeiten";
    const response = await app.request(url, { method, headers: { Origin: "http://evil.test" } });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("Host is not allowed.");
    expect(fixture.calls).toHaveLength(0);
  });
  it("accepts configured hosts behind a proxy, and probes on any host", async () => {
    start((config) => {
      config.server.allowedHosts = ["paperless-llm.test"];
    });
    const headers = { Origin: "https://paperless-llm.test", "X-Forwarded-Proto": "https" };
    const url = "http://paperless-llm.test/altbestand/anhalten";
    expect((await app.request(url, { method: "POST", headers })).status).toBe(303);
    expect((await app.request("http://10.42.0.15:3765/health")).status).toBe(200);
    expect((await app.request("http://localhost/")).status).toBe(403);
  });
  it("refuses requests from other sites", async () => {
    start();
    for (const headers of [
      { Origin: "http://evil.test" },
      { Origin: "", Referer: "http://evil.test/x" },
      { Origin: "", Referer: "" },
      { "Sec-Fetch-Site": "cross-site" },
    ])
      expect((await post("/altbestand/anhalten", {}, headers)).status).toBe(403);
    const referer = { Origin: "", Referer: "http://localhost/" };
    expect((await post("/altbestand/anhalten", {}, referer)).status).toBe(303);
  });
  it("serves version and assets, and nothing that was removed", async () => {
    vi.stubEnv("APP_VERSION", "1.2.3");
    vi.stubEnv("APP_REVISION", "abc");
    start();
    for (const path of ["/version", "/api/version"])
      expect(JSON.parse((await page(path)).html)).toEqual({ version: "1.2.3", revision: "abc" });
    for (const [path, type] of [
      ["/assets/styles.css", "text/css"],
      ["/assets/htmx.min.js", "text/javascript"],
      ["/assets/fonts/fira-sans-400.woff2", "font/woff2"],
    ]) {
      const response = await app.request(path ?? "");
      expect(response.headers.get("content-type")).toContain(type);
      expect(response.headers.get("cache-control")).toContain("public");
    }
    for (const path of ["/pruefen", "/datenschutz", "/impressum"])
      expect((await page(path)).status).toBe(404);
  });
});
describe("overview", () => {
  it("shows an empty, idle service", async () => {
    start((config) => {
      config.polling.enabled = false;
    });
    fixture.docs.clear();
    const { html } = await page("/");
    expect(html).toContain("Willkommen");
    expect(html).toContain("Der Dienst ist ausgeschaltet");
    expect(html).toContain('hx-trigger="every 30s"');
  });
  it("counts every document once, by where it stands", async () => {
    start();
    fixture.newSince("2027-01-01T00:00:00Z");
    for (const id of [2, 3, 4, 5]) fixture.docs.set(id, document(id, { title: `Dokument ${id}` }));
    const add = (id: number, stage: Job["stage"], state: Job["state"]) =>
      updateJob(fixture.db, enqueue(fixture.db, id, stage, `${stage}:${id}`, "h").id, {
        state,
        last_error: state === "retry_wait" ? "Mistral could not be reached" : null,
      });
    add(1, "metadata", "done");
    add(2, "metadata", "queued");
    add(3, "metadata", "queued");
    add(3, "ocr", "retry_wait");
    add(4, "metadata", "failed");
    await syncArchive(fixture.ctx, 0);
    expect(countStandings(fixture.ctx)).toEqual({
      fertig: 1,
      laeuft: 1,
      text: 1,
      fehler: 1,
      offen: 1,
    });
    const { html } = await page("/");
    expect(html).toContain("Einige Dokumente hängen");
    expect(html).toContain("Mistral OCR antwortet nicht");
    expect(html).toContain("1 Dokument ist noch nicht bearbeitet");
  });
  it("shows the document that is running, not one with its number in the title", async () => {
    start();
    fixture.docs.set(7, document(7, { title: "Rechnung 1" }));
    doc().title = "Läuft gerade";
    await syncArchive(fixture.ctx);
    updateJob(fixture.db, jobs().find(({ doc_id }) => doc_id === 1)?.id ?? "", {
      state: "running",
    });
    const { html } = await page("/");
    expect(html.split('id="h-now"')[1]?.split("</section>")[0]).toContain("Läuft gerade");
  });
  it("starts the link run on request, and only if it is enabled", async () => {
    start();
    expect((await post("/verknuepfung/lauf")).status).toBe(409);
    fixture.ctx.config.documentLinks.enabled = true;
    for (let click = 0; click < 2; click++)
      expect((await post("/verknuepfung/lauf")).status).toBe(303);
    expect(jobs("links")).toHaveLength(1);
  });
  it("keeps the last known state while Paperless is unreachable", async () => {
    start();
    await page("/");
    fixture.db
      .prepare("UPDATE service_state SET value='2026-01-01T00:00:00Z' WHERE key='archive_synced'")
      .run();
    fixture.fail = () => respond({}, 502);
    const { html } = await page("/");
    expect(html).toContain("Paperless antwortet nicht");
    expect(html).toContain("01.01.2026");
    expect(html).toContain("1 Dokument in Paperless");
  });
});
describe("old documents", () => {
  it("can be tried one by one before all are released", async () => {
    oldArchive(12);
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(jobs()).toEqual([]);
    const settings = (await page("/einstellungen")).html;
    expect(settings).toContain("Nächstes Dokument");
    expect(settings).toContain("Alle 12 bearbeiten");
    const response = await post("/altbestand/starten", { anzahl: "1" });
    expect(response.headers.get("location")).toBe("/verlauf?meldung=stapel");
    expect(currentBatch(fixture.ctx)).toMatchObject({ size: 1, open: 1 });
    expect((await page("/einstellungen")).html).toContain("0 von 1 fertig");
    expect((await post("/altbestand/starten", { anzahl: "1" })).status).toBe(409);
    await worker.tick();
    await worker.tick();
    const [job] = jobs();
    doc(job?.doc_id).content = document().content;
    await worker.tick();
    expect(currentBatch(fixture.ctx)).toMatchObject({ finished: 1, open: 0 });
    expect((await post("/altbestand/starten", { anzahl: "11" })).status).toBe(303);
    expect(jobs()).toHaveLength(12);
  });
  it("can be stopped, and what has started is finished", async () => {
    oldArchive(3);
    await syncArchive(fixture.ctx);
    startBackfill(fixture.ctx, 3);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "running", attempts: 1 });
    expect((await post("/altbestand/anhalten")).status).toBe(303);
    expect(jobs()).toMatchObject([{ state: "running" }]);
  });
  it("can be started by number or by the address in Paperless", async () => {
    oldArchive(3);
    fixture.docs.set(20, document(20, { title: "Rechnung 2", tags: [99] }));
    const send = (nummer: string) => post("/dokumente/bearbeiten", { nummer });
    const response = await send(" 2 ");
    expect(response.headers.get("location")).toBe("/verlauf?q=2&meldung=dokument");
    const { html } = await page("/verlauf?q=2");
    expect(html).toContain("Dokument 2");
    expect(html).not.toContain("Rechnung 2");
    expect(html).toContain('hx-trigger="every 5s"');
    expect((await send("https://paperless.test/documents/3/details")).status).toBe(303);
    expect(jobs().map(({ doc_id }) => doc_id)).toEqual([2, 3]);
    expect((await send("2")).status).toBe(409);
    expect((await send("77")).status).toBe(409);
    expect((await send("Rechnung")).status).toBe(400);
    // Neither a failed run nor a running batch gets in the way.
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "failed" });
    startBackfill(fixture.ctx, 5);
    expect((await send("2")).status).toBe(303);
    expect(claim(fixture.ctx, "me")?.doc_id).toBe(3);
    expect(claim(fixture.ctx, "me")?.doc_id).toBe(2);
  });
  it("can be picked by hand, also a second time", async () => {
    oldArchive(3);
    await syncArchive(fixture.ctx);
    const { html } = await page("/verlauf?stand=offen");
    expect(html).toContain('action="/dokumente/2/bearbeiten"');
    expect((await page("/verlauf")).html).not.toContain("Dokument 2");
    expect((await post("/dokumente/2/bearbeiten")).status).toBe(303);
    expect((await post("/dokumente/2/bearbeiten")).status).toBe(409);
    expect((await post("/dokumente/77/bearbeiten")).status).toBe(409);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "done" });
    expect((await page("/verlauf")).html).toContain("Noch einmal bearbeiten");
    expect((await post("/dokumente/2/bearbeiten")).status).toBe(303);
    expect(jobs()).toHaveLength(2);
  });
  it("get their text back when Mistral cannot read them, and the batch goes on", async () => {
    oldArchive(1);
    doc().content = "Alter Text";
    await syncArchive(fixture.ctx);
    startBackfill(fixture.ctx, 1);
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    doc().content = "[OCR blocked: Mistral answered HTTP 422]";
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect((await page("/verlauf")).html).toContain("Mistral kann diese Datei nicht lesen");
    expect(currentBatch(fixture.ctx)).toMatchObject({ open: 0 });
    await worker.tick();
    expect(countStandings(fixture.ctx)).toMatchObject({ fehler: 1 });
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
});
describe("history", () => {
  it("shows what was written, what was there before, and why", async () => {
    start();
    doc().correspondent = 42;
    await applyCandidates(fixture.ctx, 1, [
      {
        field: "custom:total",
        value: "1234.56",
        evidenceQuote: 'Total <img src=x onerror="alert(1)">',
        checks: { customFieldId: 101 },
      },
      {
        field: "correspondent",
        value: 1,
        checks: { displayValue: "Acme GmbH", previousName: "Falscher Absender" },
      },
    ]);
    await syncArchive(fixture.ctx);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "done" });
    const { html } = await page("/verlauf");
    expect(html).toContain("Falscher Absender");
    expect(html).toContain("Acme GmbH");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<img src=x");
  });
  it("finds documents and explains trouble", async () => {
    start();
    fixture.docs.set(2, document(2, { title: "Stromrechnung" }));
    await syncArchive(fixture.ctx);
    const failed = jobs().find(({ doc_id }) => doc_id === 2);
    updateJob(fixture.db, failed?.id ?? "", {
      state: "failed",
      last_error: "The language model did not return the requested structure",
    });
    const { html } = await page("/verlauf?q=strom&stand=fehler");
    expect(html).toContain("Stromrechnung");
    expect(html).toContain("keine brauchbare Antwort");
    expect((await page("/verlauf?q=nichts")).html).toContain("Kein Dokument passt");
    expect((await post(`/verlauf/${failed?.id}/erneut`)).status).toBe(303);
    expect(getJob(fixture.db, failed?.id ?? "")?.state).toBe("queued");
    expect((await post(`/verlauf/${failed?.id}/erneut`)).status).toBe(409);
    expect((await post("/verlauf/nope/erneut")).status).toBe(400);
  });
  it("puts values and errors into words", () => {
    const change = (values: Partial<Change>) =>
      ({
        field_name: "correspondent",
        original_value_json: null,
        proposed_value_json: null,
        check_results_json: null,
        ...values,
      }) as Change;
    expect(valueText("EUR1234.56", "custom:total", "monetary")).toBe("1.234,56 €");
    const created = change({ check_results_json: '{"created":true,"displayValue":"Neu"}' });
    expect(newText(created)).toBe("Neu (neu angelegt)");
    expect(previousText(created)).toBe("kein Wert");
    expect(previousText(change({ field_name: "tag:x", original_value_json: "false" }))).toBe(
      "nicht gesetzt",
    );
    expect(explain("LLM: HTTP 401").title).toBe("Das Lesemodell lehnt den Zugang ab");
    expect(explain("Something else").text).toBe("Technische Meldung: Something else");
  });
});
describe("settings", () => {
  it("lists models and fields and never shows a key", async () => {
    start(
      (config) => {
        config.fields = {
          total: { documentTypes: ["Invoice"], ignore: false },
          paid: { ignore: true },
        };
      },
      { paperlessToken: "never-show-this", decisionApiKey: "never-show-this" },
    );
    const { html } = await page("/einstellungen");
    expect(html).not.toContain("never-show-this");
    expect(html).toContain("fixture-check");
    expect(html).toContain("bleibt dir überlassen");
    expect(html).toContain("Invoice");
    fixture.fail = () => respond({}, 502);
    expect((await page("/einstellungen")).html).toContain("lassen sich gerade nicht abrufen");
  });
});
describe("command line", () => {
  it("compares decisions with existing metadata without writing", async () => {
    start();
    fixture.docs.set(1, document(1, { document_type: 2, tags: [99, 20] }));
    expect(await runCommand(["calibrate"], fixture.ctx)).toMatchObject({
      documents: 1,
      usage: { calls: 1, inputTokens: 100, outputTokens: 10 },
      fields: { document_type: { known: 1, sure: 1, right: 1, precision: 1 } },
    });
    expect(
      fixture.calls.every(({ url, method }) => method === "GET" || url.host !== "paperless.test"),
    ).toBe(true);
  });
  it("rejects removed and unknown commands", async () => {
    start();
    for (const command of ["consolidate", "reconcile", "undo", "nope"])
      await expect(runCommand([command], fixture.ctx)).rejects.toThrow("Unknown command");
  });
});
