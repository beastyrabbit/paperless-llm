import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/cli.js";
import { type Change, enqueue, getJob, type Job, updateJob } from "../src/db/store.js";
import {
  countStandings,
  currentBatch,
  isAutomatic,
  setAutomatic,
  startBackfill,
  syncArchive,
} from "../src/pipeline/archive.js";
import { NOT_REQUESTED } from "../src/pipeline/ocrState.js";
import { claim, Worker } from "../src/pipeline/worker.js";
import { createApp } from "../src/web/server.js";
import {
  durationText,
  explain,
  newText,
  previousText,
  valueText,
  wasCreated,
} from "../src/web/text.js";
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
    const url = "http://paperless-llm.test/offene/anhalten";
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
      expect((await post("/offene/anhalten", {}, headers)).status).toBe(403);
    const referer = { Origin: "", Referer: "http://localhost/" };
    expect((await post("/offene/anhalten", {}, referer)).status).toBe(303);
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
      ["/assets/fonts/sofia-sans.woff2", "font/woff2"],
    ]) {
      const response = await app.request(path ?? "");
      expect(response.headers.get("content-type")).toContain(type);
      expect(response.headers.get("cache-control")).toContain("public");
    }
    for (const path of ["/pruefen", "/verlauf", "/datenschutz", "/impressum"])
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
    expect(html).toContain("gerade ist Ruhe");
    expect(html).toContain("Der Dienst ist ausgeschaltet");
    expect(html).toContain('hx-trigger="every 30s"');
  });
  it("counts every document once, and puts it where it is right now", async () => {
    start();
    fixture.newSince("2027-01-01T00:00:00Z");
    for (const id of [2, 3, 4, 5, 6])
      fixture.docs.set(id, document(id, { title: `Dokument ${id}` }));
    const add = (id: number, stage: Job["stage"], state: Job["state"]) =>
      updateJob(fixture.db, enqueue(fixture.db, id, stage, `${stage}:${id}`, "h").id, {
        state,
        last_error: state === "retry_wait" ? "Mistral could not be reached" : null,
      });
    add(1, "metadata", "done");
    add(2, "metadata", "running");
    add(3, "metadata", "queued");
    add(3, "ocr", "retry_wait");
    add(4, "metadata", "failed");
    add(5, "metadata", "queued");
    add(5, "ocr", "running");
    await syncArchive(fixture.ctx, 0);
    expect(countStandings(fixture.ctx)).toEqual({
      fertig: 1,
      laeuft: 1,
      liest: 1,
      wartet: 1,
      fehler: 1,
      offen: 1,
    });
    const { html } = await page("/");
    const zone = (name: string) => new RegExp(`<b>(\\d+)</b> <span>${name}</span>`).exec(html)?.[1];
    expect([zone("wartet"), zone("in Arbeit"), zone("hängt"), zone("fertig")]).toEqual([
      "1",
      "2",
      "1",
      "1",
    ]);
    expect(html).toContain("Mistral OCR antwortet nicht");
    expect(html).toContain("1 wird gelesen");
    expect(html).toContain('hx-trigger="every 5s"');
    const flow = (await page("/ablauf")).html;
    for (const group of ["haengt", "arbeit", "wartet", "fertig"])
      expect(flow).toContain(`id="${group}"`);
    expect(flow).not.toContain("Dokument 6");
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
    expect(html).toContain("1 in der Schlange");
  });
});
describe("the automatic switch", () => {
  it("holds back new documents until it is turned on, and again after it is turned off", async () => {
    start();
    setAutomatic(fixture.ctx, false);
    doc().tags = [10];
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(jobs()).toEqual([]);
    const { html } = await page("/");
    expect(html).toContain("Automatik ist aus");
    expect(html).toContain("1 neues Dokument wartet darauf");
    const location = (await post("/automatik", { an: "ja" })).headers.get("location");
    expect(location).toBe("/?meldung=an");
    expect((await page("/")).html).toContain("Automatik ist an");
    expect(jobs()).toMatchObject([{ doc_id: 1, state: "queued" }]);
    // What has not begun is taken back.
    expect((await post("/automatik", { an: "nein" })).status).toBe(303);
    await worker.tick();
    expect(jobs()).toEqual([]);
    expect((await post("/automatik", { an: "vielleicht" })).status).toBe(400);
  });
  it("asks Mistral for nothing more once it is turned off, and finishes what was sent", async () => {
    start();
    fixture.docs.clear();
    for (const id of [1, 2, 3])
      fixture.docs.set(id, document(id, { content: `[OCR pending: ${NOT_REQUESTED}]`, tags: [] }));
    const asked: number[] = [];
    fixture.fail = (url, init) => {
      if (!url.pathname.endsWith("/reprocess/")) return;
      asked.push(JSON.parse(String(init.body)).documents[0]);
      setAutomatic(fixture.ctx, false);
    };
    const worker = new Worker(fixture.ctx);
    for (let tick = 0; tick < 3; tick++) await worker.tick();
    expect(asked).toHaveLength(1);
    expect(jobs()).toMatchObject([{ doc_id: asked[0], state: "retry_wait" }]);
    // Mistral did not answer in time. It has been asked, so it is asked again.
    const [ocr] = jobs("ocr").filter(({ state }) => state === "running");
    updateJob(fixture.db, ocr?.id ?? "", { state: "retry_wait", next_attempt_at: "2026-01-01" });
    await post("/automatik", { an: "nein" });
    await worker.tick();
    expect(asked).toEqual([asked[0], asked[0]]);
    doc(asked[0]).content = document().content;
    await worker.tick();
    expect(jobs()).toMatchObject([{ doc_id: asked[0], state: "done" }]);
    // The others are not lost.
    fixture.fail = undefined;
    await post("/automatik", { an: "ja" });
    await worker.tick();
    await worker.tick();
    expect(jobs("ocr").filter(({ state }) => state === "running")).toHaveLength(2);
  });
  it("finishes a document whose first question got no answer", async () => {
    start();
    fixture.fail = (url) => (url.host === "decision.test" ? respond({}, 503) : undefined);
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    await post("/automatik", { an: "nein" });
    fixture.fail = undefined;
    updateJob(fixture.db, jobs()[0]?.id ?? "", { next_attempt_at: null });
    await worker.tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
  });
  it.each([403, 429])("takes back a document Paperless refused with HTTP %i", async (status) => {
    start();
    doc().content = `[OCR pending: ${NOT_REQUESTED}]`;
    fixture.fail = (url) =>
      url.pathname.endsWith("/reprocess/") ? respond({}, status) : undefined;
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    await worker.tick();
    expect(jobs("ocr")).toMatchObject([{ state: "retry_wait", attempts: 0 }]);
    await post("/automatik", { an: "nein" });
    expect(jobs()).toEqual([]);
  });
  it("gives an old text back when nothing was sent before it was turned off", async () => {
    start();
    const values = { content: "Alter Text", tags: [10], added: "2025-01-01T00:00:00Z" };
    fixture.docs.set(1, document(1, values));
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(doc().content).toContain("not read yet");
    await post("/automatik", { an: "nein" });
    await worker.tick();
    expect(doc().content).toBe("Alter Text");
    expect(jobs()).toEqual([]);
    expect(fixture.calls.some(({ url }) => url.pathname.endsWith("/reprocess/"))).toBe(false);
  });
  it("sends nothing when it is turned off just after a job was claimed", async () => {
    start();
    fixture.fail = (url) => {
      if (url.pathname === "/api/documents/1/") setAutomatic(fixture.ctx, false);
      return undefined;
    };
    await new Worker(fixture.ctx).tick();
    expect(jobs()).toEqual([]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
  it("leaves old documents alone, and keeps what a person has asked for again", async () => {
    start();
    const pending = "[OCR pending: HTTP 503]";
    fixture.docs.set(1, document(1, { content: pending, tags: [], added: "2025-01-01T00:00:00Z" }));
    fixture.docs.set(2, document(2, { tags: [] }));
    fixture.fail = (url) => (url.host === "decision.test" ? respond({}, 400) : undefined);
    const worker = new Worker(fixture.ctx);
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker.tick();
      updateJob(fixture.db, jobs()[0]?.id ?? "", { next_attempt_at: null });
    }
    expect(jobs("ocr")).toEqual([]);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "failed" });
    await post(`/laeufe/${jobs()[0]?.id}/erneut`);
    await post("/automatik", { an: "nein" });
    expect(jobs()).toMatchObject([{ doc_id: 2, state: "queued" }]);
  });
  it("is off in a new installation", () => {
    start();
    fixture.db.prepare("DELETE FROM service_state WHERE key='automatic'").run();
    expect(isAutomatic(fixture.ctx)).toBe(false);
  });
  it("sends only the picked document to Mistral while it is off", async () => {
    start();
    setAutomatic(fixture.ctx, false);
    const marker = `[OCR pending: ${NOT_REQUESTED}]`;
    for (const id of [1, 2]) fixture.docs.set(id, document(id, { content: marker, tags: [] }));
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(jobs("ocr")).toEqual([]);
    expect((await post("/dokumente/bearbeiten", { nummer: "2" })).status).toBe(303);
    await worker.tick();
    await worker.tick();
    const asked = fixture.calls.filter(({ url }) => url.pathname.endsWith("/reprocess/"));
    expect(asked.map(({ body }) => (body as { documents: number[] }).documents)).toEqual([[2]]);
    expect((await page("/dokumente/2")).html).toContain("Mistral liest");
    doc(2).content = document().content;
    await worker.tick();
    expect(jobs()).toMatchObject([{ doc_id: 2, state: "done" }]);
  });
});
describe("old documents", () => {
  it("can be tried one by one before all are released", async () => {
    oldArchive(12);
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    expect(jobs()).toEqual([]);
    const overview = (await page("/")).html;
    expect(overview).toContain("Nächste 10 starten");
    expect(overview).toContain("Alle 12 starten");
    const response = await post("/offene/starten", { anzahl: "1" });
    expect(response.headers.get("location")).toBe("/?meldung=stapel");
    expect(currentBatch(fixture.ctx)).toMatchObject({ size: 1, open: 1 });
    expect((await page("/")).html).toContain("0 von 1 fertig");
    expect((await post("/offene/starten", { anzahl: "1" })).status).toBe(409);
    await worker.tick();
    await worker.tick();
    const [job] = jobs();
    doc(job?.doc_id).content = document().content;
    await worker.tick();
    expect(currentBatch(fixture.ctx)).toMatchObject({ finished: 1, open: 0 });
    expect((await post("/offene/starten", { anzahl: "11" })).status).toBe(303);
    expect(jobs()).toHaveLength(12);
  });
  it("can be stopped, and what has started is finished", async () => {
    oldArchive(3);
    await syncArchive(fixture.ctx);
    startBackfill(fixture.ctx, 3);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "running", attempts: 1 });
    expect((await post("/offene/anhalten")).status).toBe(303);
    expect(jobs()).toMatchObject([{ state: "running" }]);
  });
  it("can be started by number or by the address in Paperless", async () => {
    oldArchive(3);
    fixture.docs.set(20, document(20, { title: "Rechnung 2", tags: [99] }));
    const send = (nummer: string) => post("/dokumente/bearbeiten", { nummer });
    const response = await send(" 2 ");
    expect(response.headers.get("location")).toBe("/dokumente/2?meldung=dokument");
    const { html } = await page("/ablauf?q=2");
    expect(html).toContain("Dokument 2");
    expect(html).not.toContain("Rechnung 2");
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
    const { html } = await page("/ablauf?stand=offen");
    expect(html).toContain('action="/dokumente/2/bearbeiten"');
    expect((await page("/ablauf")).html).not.toContain("Dokument 2");
    expect((await post("/dokumente/2/bearbeiten")).status).toBe(303);
    expect((await post("/dokumente/2/bearbeiten")).status).toBe(409);
    expect((await post("/dokumente/77/bearbeiten")).status).toBe(409);
    updateJob(fixture.db, jobs()[0]?.id ?? "", { state: "done" });
    expect((await page("/dokumente/2")).html).toContain("Noch einmal durchlaufen lassen");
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
    expect((await page("/ablauf")).html).toContain("Mistral kann diese Datei nicht lesen");
    expect(currentBatch(fixture.ctx)).toMatchObject({ open: 0 });
    await worker.tick();
    expect(countStandings(fixture.ctx)).toMatchObject({ fehler: 1 });
    expect(fixture.providerCalls("decision.test")).toHaveLength(0);
  });
});
describe("one document", () => {
  it("shows what every step found, and what was there before", async () => {
    start();
    Object.assign(doc(), { correspondent: 42, document_type: 2 });
    fixture.catalog.correspondents.push({ id: 42, name: "Falscher Absender" });
    fixture.decide = (question) => {
      if (question.type === "choice") return [Object.keys(question.criteria)[0] ?? "", 0.95];
      return question.instructions.includes('"finance"') ? 0.97 : 0.99;
    };
    fixture.llm.document_fields = () => ({
      title: "Rechnung <img src=x>",
      '"total"': { value: "999,99", quote: "Total 999,99 EUR" },
      '"invoice_number"': { value: "12345", quote: "Invoice 12345" },
    });
    fixture.llm.field_check = () => ({ f0: { value: "1.234,56", quote: "Total 1.234,56 EUR" } });
    await new Worker(fixture.ctx).tick();
    expect(jobs()).toMatchObject([{ state: "done" }]);
    const { html } = await page("/dokumente/1");
    const step = (key: string) => html.split(`id="h-${key}"`)[1]?.split("</section>")[0] ?? "";
    expect(step("text")).toContain("2 Seiten");
    expect(step("text")).toContain("Contact billing@acme.test");
    expect(step("choice")).toContain("finance");
    expect(step("choice")).toContain("97 % sicher");
    expect(step("entities")).toContain("Acme GmbH");
    expect(step("entities")).toContain("<s>Falscher Absender</s>");
    expect(step("fields")).toContain("Gelesen wurde zuerst 999,99\u00a0€");
    expect(step("fields")).toContain("Steht nicht im Dokument");
    expect(step("write")).toContain("geschrieben und zurückgelesen");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("hx-get");
    // A second run that changes nothing says so, and keeps showing what the first one wrote.
    expect((await post("/dokumente/1/bearbeiten")).status).toBe(303);
    await new Worker(fixture.ctx).tick();
    const again = (await page("/dokumente/1")).html;
    expect(again).toContain("Nichts zu schreiben");
    expect(again).toContain("Aus früheren Durchläufen");
  });
  it("shows the running step and refreshes itself, and keeps finished steps after a failure", async () => {
    start();
    let during = "";
    fixture.llm.document_fields = () => "not json";
    const { request } = fixture.ctx.llm as unknown as { request: typeof fetch };
    Object.assign(fixture.ctx.llm, {
      request: async (...input: Parameters<typeof fetch>) => {
        during = (await page("/dokumente/1")).html;
        return request(...input);
      },
    });
    const worker = new Worker(fixture.ctx);
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker.tick();
      updateJob(fixture.db, jobs()[0]?.id ?? "", { next_attempt_at: null });
    }
    expect(during).toContain("Felder läuft seit");
    expect(during).toContain('hx-trigger="every 4s"');
    expect(during).toContain('class="step step-done" id="entities"');
    const { html } = await page("/dokumente/1");
    expect(html).toContain("Hängt bei „Felder“");
    expect(html).toContain("keine brauchbare Antwort");
    expect(html).toContain('class="step step-done" id="entities"');
    expect(html).toContain('class="step step-next" id="write"');
  });
  it("stays at the last step while the clean-up fails", async () => {
    start();
    fixture.fail = (url) => (url.pathname.endsWith("/bulk_edit/") ? respond({}, 403) : undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const worker = new Worker(fixture.ctx);
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker.tick();
      if (jobs()[0]?.state === "retry_wait")
        updateJob(fixture.db, jobs()[0]?.id ?? "", { next_attempt_at: null });
    }
    expect((await page("/dokumente/1")).html).toContain("Hängt bei „Schreiben“");
  });
  it("can be opened before it was started, and is unknown without Paperless", async () => {
    oldArchive(1);
    await syncArchive(fixture.ctx);
    const { html } = await page("/dokumente/1");
    expect(html).toContain("Noch nicht gestartet");
    expect(html).toContain('action="/dokumente/1/bearbeiten"');
    expect((await page("/dokumente/77")).status).toBe(404);
    expect((await page("/dokumente/x")).status).toBe(400);
  });
});
describe("flow", () => {
  it("finds documents and explains trouble", async () => {
    start();
    fixture.docs.set(2, document(2, { title: "Stromrechnung" }));
    await syncArchive(fixture.ctx);
    const failed = jobs().find(({ doc_id }) => doc_id === 2);
    updateJob(fixture.db, failed?.id ?? "", {
      state: "failed",
      last_error: "The language model did not return the requested structure",
    });
    const { html } = await page("/ablauf?q=strom");
    expect(html).toContain("Stromrechnung");
    expect(html).toContain("keine brauchbare Antwort");
    expect((await page("/ablauf?q=nichts")).html).toContain("Kein Dokument passt");
    expect((await post(`/laeufe/${failed?.id}/erneut`)).headers.get("location")).toBe(
      "/dokumente/2?meldung=versuch",
    );
    expect(getJob(fixture.db, failed?.id ?? "")?.state).toBe("queued");
    expect((await post(`/laeufe/${failed?.id}/erneut`)).status).toBe(409);
    expect((await post("/laeufe/nope/erneut")).status).toBe(404);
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
    expect(newText(created)).toBe("Neu");
    expect(wasCreated(created)).toBe(true);
    expect(previousText(created)).toBeUndefined();
    expect(
      previousText(change({ field_name: "tag:x", original_value_json: "false" })),
    ).toBeUndefined();
    expect([34_000, 252_000, 7_500_000].map(durationText)).toEqual([
      "34 s",
      "4 min 12 s",
      "2 h 5 min",
    ]);
    expect(explain("LLM: HTTP 401").title).toBe("Das Lesemodell lehnt den Zugang ab");
    // An old document has its former text back, so this is the only place that shows the checksum.
    expect(explain("five attempts broke off. Checksum abc123").text).toContain("allow abc123");
    expect(explain("Decision: the answer is not JSON").title).toContain("keine brauchbare Antwort");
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
    const custom_fields = [{ field: 105, value: "option-a" }];
    fixture.docs.set(1, document(1, { document_type: 2, tags: [99, 20], custom_fields }));
    expect(await runCommand(["calibrate"], fixture.ctx)).toMatchObject({
      documents: 1,
      usage: { calls: 1, inputTokens: 100, outputTokens: 10 },
      fields: {
        document_type: { known: 1, sure: 1, right: 1, precision: 1 },
        "custom:category": { known: 1, sure: 1, right: 1 },
        // The model was not sure, although Paperless has the tag.
        "tag:finance": { known: 1, sure: 0, precision: null },
      },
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
