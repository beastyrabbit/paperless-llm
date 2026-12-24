import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/cli.js";
import {
  type Change,
  enqueue,
  getJob,
  type Job,
  type Proposal,
  updateJob,
} from "../src/db/store.js";
import { applyCandidates, heldChanges } from "../src/pipeline/apply.js";
import {
  countStandings,
  currentBatch,
  PAUSE_AT,
  startBackfill,
  syncArchive,
} from "../src/pipeline/archive.js";
import { claim, Worker } from "../src/pipeline/worker.js";
import { createApp } from "../src/web/server.js";
import { valueText, whyHeld } from "../src/web/text.js";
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
const total = (passed = false) => ({
  field: "custom:total",
  value: "1234.56",
  passed,
  evidenceQuote: "Total 1.234,56 EUR",
  checks: { customFieldId: 101, grounded: true, typeValid: true, valueInQuote: true },
});
const sender = (value: number | null = 1) => ({ field: "correspondent", value, passed: false });

describe("access", () => {
  it.each([
    "GET",
    "POST",
  ])("refuses unknown hosts on %s without showing anything", async (method) => {
    start();
    const url = "http://evil.test/pruefen/dokumente/1";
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
  it("serves version, legal pages and assets", async () => {
    vi.stubEnv("APP_VERSION", "1.2.3");
    vi.stubEnv("APP_REVISION", "abc");
    start();
    for (const path of ["/version", "/api/version"])
      expect(JSON.parse((await page(path)).html)).toEqual({ version: "1.2.3", revision: "abc" });
    for (const [path, lang] of [
      ["/privacy", "en"],
      ["/datenschutz", "de"],
      ["/impressum", "de"],
      ["/legal-notice", "en"],
    ])
      expect((await page(path ?? "")).html).toContain(`lang="${lang}"`);
    for (const [path, type] of [
      ["/assets/styles.css", "text/css"],
      ["/assets/htmx.min.js", "text/javascript"],
      ["/assets/fonts/fira-sans-400.woff2", "font/woff2"],
    ]) {
      const response = await app.request(path ?? "");
      expect(response.headers.get("content-type")).toContain(type);
      expect(response.headers.get("cache-control")).toContain("public");
    }
    expect((await page("/activity")).status).toBe(404);
  });
});
describe("overview", () => {
  it("shows an empty, idle service", async () => {
    start((config) => {
      config.polling.enabled = false;
    });
    doc().title = "Alter Brief";
    const { html } = await page("/");
    expect(html).toContain('lang="de"');
    expect(html).toContain("Nichts zu tun");
    expect(html).toContain("Der Dienst ist ausgeschaltet");
    expect(html).toContain("1 Dokument ist noch nicht bearbeitet");
    expect(html).toContain("Alle 1 bearbeiten");
  });
  it("counts every document once, by where it stands", async () => {
    start();
    for (let id = 2; id <= 7; id++) fixture.docs.set(id, document(id));
    await syncArchive(fixture.ctx);
    const job = (id: number, stage: Job["stage"], state: Job["state"]) =>
      updateJob(fixture.db, enqueue(fixture.db, id, stage, `${stage}:${id}`, "h").id, { state });
    job(2, "metadata", "done");
    job(3, "metadata", "running");
    job(4, "metadata", "failed");
    job(5, "metadata", "retry_wait");
    job(5, "ocr", "retry_wait");
    job(6, "metadata", "done");
    job(6, "ocr", "failed");
    job(7, "metadata", "done");
    await applyCandidates(fixture.ctx, 7, [total()]);
    expect(countStandings(fixture.ctx)).toEqual({
      fertig: 1,
      dir: 1,
      laeuft: 1,
      text: 1,
      fehler: 2,
      offen: 1,
    });
    const { html } = await page("/");
    expect(html).toContain("1 Entscheidung wartet auf dich");
    expect(html).toContain("Fertig 1, Bei dir 1, In Arbeit 1");
  });
  it("works through old documents after new ones and pauses while many wait", async () => {
    start();
    for (let id = 2; id <= PAUSE_AT + 5; id++) fixture.docs.set(id, document(id, { tags: [] }));
    await page("/");
    expect((await post("/altbestand/starten", { anzahl: "3" })).status).toBe(303);
    expect(currentBatch(fixture.ctx)).toMatchObject({ size: 3, open: 3, paused: false });
    expect((await post("/altbestand/starten", { anzahl: "3" })).status).toBe(409);
    enqueue(fixture.db, 1, "metadata", "new", fixture.ctx.configHash);
    expect(claim(fixture.ctx, "w")?.idempotency_key).toBe("new");
    for (let id = 1; id <= PAUSE_AT; id++) await applyCandidates(fixture.ctx, id, [total()]);
    expect(claim(fixture.ctx, "w")).toBeUndefined();
    expect((await page("/")).html).toContain("Der Stapel pausiert");
    fixture.db.prepare("UPDATE changes SET status='rejected' WHERE doc_id=1").run();
    expect(claim(fixture.ctx, "w")?.idempotency_key).toMatch(/^backfill:/);
    await post("/altbestand/anhalten");
    expect(currentBatch(fixture.ctx)).toMatchObject({ size: 1, open: 1 });
  });
  it("processes an old document that has no request tag", async () => {
    start();
    doc().tags = [];
    await syncArchive(fixture.ctx);
    expect(startBackfill(fixture.ctx, 5)).toBe(1);
    await new Worker(fixture.ctx).tick();
    expect(doc()).toMatchObject({ document_type: 2, correspondent: 1 });
    await syncArchive(fixture.ctx, 0);
    expect((await page("/")).html).toContain("Der Dienst hat jedes Dokument schon einmal");
  });
  it("starts the link run on request, and only if it is enabled", async () => {
    start();
    expect((await post("/verknuepfung/lauf")).status).toBe(409);
    fixture.ctx.config.documentLinks.enabled = true;
    for (let click = 0; click < 2; click++)
      expect((await post("/verknuepfung/lauf")).headers.get("location")).toBe("/?meldung=lauf");
    expect(fixture.db.prepare("SELECT * FROM jobs WHERE stage='links'").all()).toHaveLength(1);
  });
  it("keeps the last known state while Paperless is unreachable", async () => {
    start();
    doc().title = "Stromrechnung";
    await syncArchive(fixture.ctx);
    fixture.db.prepare("UPDATE service_state SET value='2020-01-01T00:00:00Z'").run();
    fixture.fail = () => respond({}, 502);
    const { status, html } = await page("/");
    expect(status).toBe(200);
    expect(html).toContain("Paperless antwortet nicht");
    expect(html).toContain("1 Dokumente im Archiv");
  });
});
describe("texts", () => {
  it("explains every reason in German", () => {
    const held = (reason: string) =>
      whyHeld({ check_results_json: JSON.stringify({ reason }) } as Change);
    expect(held("You decided this for Muster AG")).toContain("„Muster AG“");
    expect(held("The document says Muster")).toContain("Im Dokument steht „Muster“");
    expect(held("You rejected the name Muster before")).toContain("abgelehnt");
    expect(held("Something else")).toBe("Technische Meldung: Something else");
    expect(valueText("EUR1234.56", "custom:total", "monetary")).toBe("1.234,56\u00a0€");
  });
});
describe("review", () => {
  it("shows value, reason and passage, and preselects nothing", async () => {
    start();
    doc().content = 'Kopf\n<img src=x onerror="alert(1)">\nTotal   1.234,56 EUR\nFuß';
    await applyCandidates(fixture.ctx, 1, [total()]);
    const { html } = await page("/pruefen");
    expect(html).toContain("1.234,56");
    expect(html).toContain("<mark>Total   1.234,56 EUR</mark>");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("In Paperless steht noch nichts");
    expect(html).toMatch(/value="offen" checked/);
    expect(html).not.toMatch(/value="uebernehmen" checked/);
  });
  it("saves each decision on its own", async () => {
    start();
    const number = { ...total(), field: "custom:invoice_number", value: "12345" };
    number.checks = { ...number.checks, customFieldId: 103 };
    const date = { field: "created", value: "2026-11-02", passed: false };
    await applyCandidates(fixture.ctx, 1, [total(), number, date]);
    const [first, second, third] = heldChanges(fixture.ctx, 1);
    expect((await post("/pruefen/dokumente/1", {})).status).toBe(400);
    const response = await post("/pruefen/dokumente/1", {
      [`wahl-${first?.id}`]: "uebernehmen",
      [`wahl-${second?.id}`]: "verwerfen",
      [`wahl-${third?.id}`]: "offen",
    });
    expect(response.headers.get("location")).toBe("/pruefen?meldung=gespeichert");
    expect(doc()).toMatchObject({
      custom_fields: [{ field: 101, value: "1234.56" }],
      created: "2026-11-21",
    });
    expect(heldChanges(fixture.ctx, 1)).toMatchObject([{ field_name: "created" }]);
    expect((await page("/pruefen?meldung=gespeichert")).html).toContain("ist gespeichert");
  });
  it("lets a person pick the sender the service could not find", async () => {
    start();
    fixture.catalog.correspondents.push({ id: 7, name: "Stadtwerke" });
    await applyCandidates(fixture.ctx, 1, [sender(null)]);
    const [change] = heldChanges(fixture.ctx, 1);
    const { html } = await page("/pruefen");
    expect(html).toContain("nicht erkannt");
    expect(html).toContain('<option value="7">Stadtwerke</option>');
    const save = (entry: string) =>
      post("/pruefen/dokumente/1", {
        [`wahl-${change?.id}`]: "uebernehmen",
        [`eintrag-${change?.id}`]: entry,
      });
    const nothing = await save("");
    expect(nothing.status).toBe(400);
    expect(await nothing.text()).toContain("Wähle erst einen Eintrag");
    expect((await save("999")).status).toBe(502);
    expect((await save("7")).status).toBe(303);
    expect(doc().correspondent).toBe(7);
  });
  it("takes a picked entry as a decision even if the switch was left alone", async () => {
    start();
    fixture.catalog.correspondents.push({ id: 7, name: "Stadtwerke" });
    await applyCandidates(fixture.ctx, 1, [sender(1)]);
    const [change] = heldChanges(fixture.ctx, 1);
    const save = (entry: string) =>
      post("/pruefen/dokumente/1", {
        [`wahl-${change?.id}`]: "offen",
        [`eintrag-${change?.id}`]: entry,
      });
    // The proposed entry is preselected in the list, so it says nothing.
    expect((await save("1")).status).toBe(400);
    expect((await save("7")).status).toBe(303);
    expect(doc().correspondent).toBe(7);
  });
  it("says so when a value changed in Paperless in the meantime", async () => {
    start();
    await applyCandidates(fixture.ctx, 1, [total()]);
    const [change] = heldChanges(fixture.ctx, 1);
    doc().custom_fields = [{ field: 101, value: "9.00" }];
    const response = await post("/pruefen/dokumente/1", { [`wahl-${change?.id}`]: "uebernehmen" });
    expect(response.headers.get("location")).toBe("/pruefen?meldung=teilweise");
    expect(doc().custom_fields).toEqual([{ field: 101, value: "9.00" }]);
  });
  it.each([
    ["neu", {}, "Acme Versand"],
    ["1", {}, "Acme GmbH"],
    ["anderer", { eintrag: "7" }, "Stadtwerke"],
    ["leer", {}, undefined],
  ])("decides a new name with %s", async (wahl, extra, expected) => {
    start();
    fixture.catalog.correspondents.push({ id: 7, name: "Stadtwerke" });
    const name = "Acme Versand";
    await applyCandidates(fixture.ctx, 1, [
      { ...sender(), value: name, newEntity: { kind: "correspondent", name } },
    ]);
    const { id } = fixture.db.prepare("SELECT * FROM proposals").get() as Proposal;
    const { html } = await page("/pruefen");
    expect(html).toContain("Neuer Absender");
    expect(html).toContain("Acme GmbH");
    const url = `/pruefen/namen/${id}`;
    if (wahl === "anderer") expect((await post(url, { wahl })).status).toBe(400);
    expect((await post(url, { wahl, ...extra })).status).toBe(303);
    const chosen = fixture.catalog.correspondents.find((entry) => entry.id === doc().correspondent);
    expect(chosen?.name).toBe(expected);
    expect((await post(url, { wahl })).status).toBe(409);
  });
  it("decides links and does not ask again", async () => {
    start();
    const link = {
      field: "link:related:2",
      value: true,
      passed: false,
      checks: { customFieldId: 200, linkTarget: 2 },
    };
    await applyCandidates(fixture.ctx, 1, [link]);
    const [change] = heldChanges(fixture.ctx, 1);
    expect((await page("/pruefen")).html).toContain("Gehören diese beiden Dokumente zusammen?");
    const url = `/pruefen/verknuepfungen/${change?.id}`;
    expect((await post(url, { wahl: "vielleicht" })).status).toBe(400);
    expect((await post(url, { wahl: "ja" })).status).toBe(303);
    expect(doc().custom_fields).toEqual([{ field: 200, value: [2] }]);
    expect((await post(url, { wahl: "nein" })).status).toBe(409);
  });
  it("stays usable when a document was deleted, and forgets it later", async () => {
    start();
    fixture.docs.set(2, document(2));
    for (const id of [1, 2]) await applyCandidates(fixture.ctx, id, [total()]);
    fixture.docs.delete(2);
    const { html } = await page("/pruefen");
    expect(html).toContain("1.234,56");
    expect(html).not.toContain("disabled");
    await syncArchive(fixture.ctx);
    expect(heldChanges(fixture.ctx, 2)).toEqual([]);
    expect(heldChanges(fixture.ctx, 1)).toHaveLength(1);
  });
  it("stays readable but locked while Paperless is unreachable", async () => {
    start();
    await applyCandidates(fixture.ctx, 1, [total()]);
    fixture.fail = () => respond({}, 502);
    const { html } = await page("/pruefen");
    expect(html).toContain("Paperless antwortet nicht");
    expect(html).toContain("Total 1.234,56 EUR");
    expect(html).toMatch(/<fieldset disabled/);
    const [change] = heldChanges(fixture.ctx, 1);
    const response = await post("/pruefen/dokumente/1", { [`wahl-${change?.id}`]: "uebernehmen" });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("vermutlich antwortet Paperless nicht");
    expect(heldChanges(fixture.ctx, 1)).toHaveLength(1);
  });
});
describe("history", () => {
  it("shows what was written, finds documents and explains trouble", async () => {
    start();
    doc().title = "Rechnung <b>";
    fixture.docs.set(2, document(2, { title: "Scan", content: "[OCR blank]" }));
    await new Worker(fixture.ctx).tick();
    await syncArchive(fixture.ctx, 0);
    const all = await page("/verlauf");
    expect(all.html).toContain("Rechnung &lt;b>".replace(">", "&gt;"));
    expect(all.html).toContain("Dokumenttyp");
    expect(all.html).toContain("keine Schrift gefunden");
    expect((await page("/verlauf?stand=fertig&q=scan")).html).toContain("Kein Dokument passt");
    expect((await page("/verlauf?q=2")).html).toContain("Nr. 2");
    expect((await page("/verlauf?stand=quatsch&anzahl=x")).status).toBe(200);
  });
  it("tries again on request, or finishes a document without text for good", async () => {
    start();
    doc().content = "[OCR blank]";
    const worker = new Worker(fixture.ctx);
    await worker.tick();
    const job = fixture.db.prepare("SELECT * FROM jobs WHERE stage='ocr'").get() as Job;
    expect((await post(`/verlauf/${job.id}/erneut`)).status).toBe(303);
    expect(getJob(fixture.db, job.id)?.state).toBe("queued");
    expect((await post(`/verlauf/${job.id}/erneut`)).status).toBe(409);
    updateJob(fixture.db, job.id, { state: "failed" });
    expect((await post(`/verlauf/${job.id}/ohne-text`)).status).toBe(303);
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("done");
    expect(doc().tags).toEqual([99]);
    expect(countStandings(fixture.ctx)).toMatchObject({ fertig: 1, offen: 0 });
    expect((await post(`/verlauf/${job.id}/ohne-text`)).status).toBe(409);
    // Asking for the document again is a new request.
    doc().tags = [99, 10];
    await worker.tick();
    expect(getJob(fixture.db, job.id)?.state).toBe("failed");
    expect((await post("/verlauf/nope/erneut")).status).toBe(400);
  });
});
describe("settings", () => {
  it("lists the fields of Paperless and never shows a key", async () => {
    start(
      (config) => {
        config.fields.total = { documentTypes: ["Invoice"], ignore: false };
        config.fields.paid = { ignore: true };
      },
      { paperlessToken: "never-show-this", decisionApiKey: "never-show-this" },
    );
    const { html } = await page("/einstellungen");
    expect(html).toContain("mistral-ocr-latest");
    expect(html).toContain("invoice_number");
    expect(html).toContain("bleibt dir überlassen");
    expect(html).toContain("fehlt");
    expect(html).not.toContain("never-show-this");
    fixture.fail = () => respond({}, 502);
    expect((await page("/einstellungen")).html).toContain("nicht abrufen");
  });
});
describe("command line", () => {
  it("compares decisions with existing metadata without writing", async () => {
    start();
    fixture.docs.set(1, document(1, { correspondent: 1, document_type: 2 }));
    fixture.docs.set(2, document(2, { correspondent: 9, content: "[OCR blank]" }));
    expect(await runCommand(["calibrate"], fixture.ctx)).toMatchObject({
      documents: 1,
      usage: { calls: 1, inputTokens: 100, outputTokens: 10 },
      fields: { correspondent: { known: 1, sure: 1, right: 1, precision: 1 } },
    });
    expect(fixture.providerCalls("cloud.test")).toHaveLength(0);
    expect(
      fixture.calls.some(({ url, method }) => url.host === "paperless.test" && method !== "GET"),
    ).toBe(false);
  });
  it("rejects removed and unknown commands", async () => {
    start();
    for (const command of ["reconcile", "consolidate", "undo", "unknown"])
      await expect(runCommand([command], fixture.ctx)).rejects.toThrow("Unknown");
  });
});
