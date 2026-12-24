import { afterEach, describe, expect, it } from "vitest";
import type { OpenField } from "../src/config/index.js";
import { enqueue, getJob } from "../src/db/store.js";
import type { Candidate } from "../src/pipeline/context.js";
import { gate, groundedWindow, parseDate, parseMoney, parseUrl } from "../src/pipeline/gate.js";
import { classify, templateTitle } from "../src/pipeline/layer2Classify.js";
import { extract } from "../src/pipeline/layer3Extract.js";
import { NONE, normalize, shortlist, UNRESOLVED } from "../src/pipeline/shortlist.js";
import { metadata } from "../src/pipeline/worker.js";
import { document, Fixture } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());
const open = (name: string, kind: OpenField["kind"], semanticCheck = false): OpenField => ({
  name,
  kind,
  required: true,
  semanticCheck,
});
describe("shortlists and Layer 2", () => {
  it("matches entity names as whole words rather than inside other words", () => {
    const entities = [
      { id: 1, name: "Leasing" },
      { id: 2, name: "ING" },
    ];
    expect(shortlist("leasing", entities, 1).entities[0]?.id).toBe(1);
    expect(shortlist("ING account", entities, 1).entities[0]?.id).toBe(2);
  });
  it("limits generated template titles to the Paperless maximum", () => {
    fixture = new Fixture((config) => {
      config.documentTypes.Invoice = {
        titleTemplate: "x".repeat(200),
        openFields: [],
        selectFields: [],
      };
    });
    expect(String(templateTitle(fixture.ctx, [], document(), "Invoice")?.value)).toHaveLength(128);
  });
  it("uses the document type set in Paperless instead of asking for it", async () => {
    fixture = new Fixture();
    fixture.catalog.document_types.push({ id: 3, name: "Letter" });
    const doc = document(1, { document_type: 3 });
    const result = await classify(fixture.ctx, doc, fixture.catalog);
    expect(result.documentTypeName).toBe("Letter");
    expect(result.fields[0]).toMatchObject({ field: "document_type", value: 3, passed: true });
    expect(fixture.providerCalls("jev.test")).toHaveLength(1);
  });
  it("offers storage paths with their templates and accepts that none applies", async () => {
    fixture = new Fixture();
    fixture.catalog.storage_paths.push({ id: 7, name: "Finance", path: "finance/{{ title }}" });
    const find = async () =>
      (await classify(fixture.ctx, document(), fixture.catalog)).fields.find(
        (field) => field.field === "storage_path",
      );
    expect(await find()).toMatchObject({ value: 7, passed: true });
    expect(JSON.stringify(fixture.calls.at(-1)?.body)).toContain("Finance (finance/{{ title }})");
    fixture.jev = () => ({
      type: "choice",
      choice: NONE,
      confidence: 0.99,
      probabilities: { [NONE]: 1 },
    });
    expect(await find()).toMatchObject({ value: null, passed: true });
  });
  it("ranks names found in the text first and keeps both sentinels", () => {
    const result = shortlist(
      "Acme GmbH\nbilling@acme.test",
      [
        { id: 3, name: "Unrelated" },
        { id: 1, name: "Acme GmbH" },
      ],
      1,
    );
    expect(Object.keys(result.criteria)).toEqual(["1", NONE, UNRESOLVED]);
    expect(normalize("Müller GmbH")).toBe(normalize("Mueller AG"));
    expect(() => shortlist("", [], 254)).toThrow();
  });
  it("limits total choices to 255 with both sentinels", () => {
    const result = shortlist(
      "Acme",
      Array.from({ length: 500 }, (_, index) => ({ id: index + 1, name: `Entity ${index}` })),
      253,
    );
    expect(Object.keys(result.criteria)).toHaveLength(255);
  });
  it("builds a deterministic title from classified fields", async () => {
    fixture = new Fixture((config) => {
      config.documentTypes.Invoice = {
        titleTemplate: "{correspondent} {created}",
        openFields: [],
        selectFields: [],
      };
    });
    const job = enqueue(fixture.db, 1, "metadata", "test", fixture.ctx.configHash);
    await metadata(fixture.ctx, job);
    expect(fixture.docs.get(1)?.title).toBe("Acme GmbH 2026-11-21");
    expect(fixture.providerCalls("cloud.test")).toHaveLength(1);
    expect(getJob(fixture.db, job.id)?.usage_json).toContain('"provider":"jev"');
    expect(fixture.docs.get(1)?.tags).toEqual([99]);
  });
  it("classifies curated tags and applicable boolean/select fields", async () => {
    fixture = new Fixture((config) => {
      config.tags.curated = { finance: "Financial documents" };
      config.documentTypes.Invoice = {
        openFields: [open("paid", "boolean"), open("category", "select")],
        selectFields: [],
      };
    });
    const result = await classify(fixture.ctx, document(), fixture.catalog);
    expect(result.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "tag:finance", value: true, passed: true }),
        expect.objectContaining({ field: "custom:paid", value: true, passed: true }),
        expect.objectContaining({ field: "custom:category", value: "option-a", passed: true }),
      ]),
    );
  });
  it("keeps every field open when Jev cannot decide", async () => {
    fixture = new Fixture();
    fixture.jev = () => ({
      type: "choice",
      choice: UNRESOLVED,
      confidence: 0.99,
      probabilities: { [UNRESOLVED]: 1 },
    });
    expect(
      (await classify(fixture.ctx, document(), fixture.catalog)).fields.every(
        (field) => !field.passed,
      ),
    ).toBe(true);
  });
});
describe("bounded gate", () => {
  it.each([
    ["9999.00", "Rechnung", false],
    ["1.234,56 EUR", "Gesamtbetrag: 1.234,56 €", true],
    ["1234.00", "Gesamtbetrag: 1.234 €", true],
    ["1234.56", "Total: 1,234.56 USD", true],
    ["1234.56", "Total: 91234.56 USD", false],
  ])("checks that monetary value %s is supported by quote %s", async (value, quote, passed) => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      quote,
      [{ field: "custom:total", value, evidenceQuote: quote, confidence: 1 }],
      [],
      fixture.catalog,
      [open("total", "monetary")],
    );
    expect(result[0]).toMatchObject({ passed, checks: { grounded: true, valueInQuote: passed } });
  });
  it.each([
    ["date", "2026-01-02", "Datum 2.1.2026", true],
    ["date", "2026-01-02", "Datum 2026-01-02", true],
    ["date", "2026-01-02", "Datum 3.1.2026", false],
    ["date", "2026-01-02", "Berlin, den 2. Januar 2026", true],
    ["date", "2026-01-02", "Nr. 12.1.2026", false],
    ["url", "https://www.acme.test/pay", "Zahlen unter www.acme.test/pay.", true],
    ["url", "https://acme.test", "Mail an info@acme.test", false],
    ["url", "https://acme.test", "siehe acme.test/pay", false],
    ["longtext", "Apfel 2 1,00\nBirne 1 0,50", "| Apfel | 2 | 1,00 |\n| Birne | 1 | 0,50 |", true],
    ["longtext", "Apfel 2 1,00\nKiwi 1 0,50", "| Apfel | 2 | 1,00 |\n| Birne | 1 | 0,50 |", false],
    ["string", "Invoice 123", "INVOICE\n   123", true],
    ["string", "Invoice 123", "Invoice 124", false],
    ["integer", 1234, "Anzahl 1.234", true],
    ["float", 1234.5, "Wert 1.234,5", true],
    ["float", 1234.5, "Wert 1,234.5", true],
    ["integer", 1234, "Anzahl 91234", false],
  ] as const)("grounds %s values against the quote", async (kind, value, quote, passed) => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      quote,
      [{ field: "custom:invoice_number", value, evidenceQuote: quote, confidence: 1 }],
      [],
      fixture.catalog,
      [open("invoice_number", kind)],
    );
    expect(result[0]).toMatchObject({ passed, checks: { valueInQuote: passed } });
  });
  it.each([
    null,
    "not_applicable",
  ])("keeps missing entity answers unresolved: %s", async (value) => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      "",
      ["tag:finance", "correspondent", "document_type"].map((field) => ({
        field,
        value,
        evidenceQuote: null,
        confidence: 1,
      })),
      [],
      fixture.catalog,
      [],
    );
    expect(
      result.every((candidate) => !candidate.passed && candidate.checks?.typeValid === false),
    ).toBe(true);
    expect(result[0]?.checks?.tagId).toBe(20);
  });
  it("keeps document type unresolved when L3 returns null", async () => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      "source",
      [{ field: "document_type", value: null, evidenceQuote: null, confidence: 1 }],
      [],
      fixture.catalog,
      [],
    );
    expect(result[0]?.passed).toBe(false);
    expect(result[0]?.checks?.typeValid).toBe(false);
  });
  it.each([
    ["21.11.2026", "2026-11-21"],
    ["2024-02-29", "2024-02-29"],
    ["21. November 2026", "2026-11-21"],
    ["3. März 2026", "2026-03-03"],
    ["1. Dez. 2026", "2026-12-01"],
    ["5.1.26", "2026-01-05"],
    ["31.02.2026", null],
    ["11/21/2026", null],
  ])("validates date %s", (input, expected) => expect(parseDate(input)).toBe(expected));
  it.each([
    ["1.234,56 EUR", "1234.56"],
    ["142.80", "142.80"],
    ["1,234.56 USD", "1234.56"],
    ["-42,50 €", "-42.50"],
    ["12oops", null],
    ["1,234", null],
  ])("validates money %s", (input, expected) => expect(parseMoney(input)).toBe(expected));
  it("grounds normalized whitespace but sends only a raw OCR window to the selective noul check", async () => {
    fixture = new Fixture();
    const ocr = "Header\nAcme   GmbH\nTotal 1.234,56 EUR\nFooter";
    const response = await gate(
      fixture.ctx,
      ocr,
      [
        {
          field: "correspondent",
          value: 1,
          evidenceQuote: "Acme GmbH",
          confidence: 0.99,
        },
        {
          field: "custom:total",
          value: "1.234,56 EUR",
          evidenceQuote: "Total 1.234,56 EUR",
          confidence: 0.99,
        },
      ],
      [{ field: "correspondent", value: null, passed: false, confidence: 0.5 }],
      fixture.catalog,
      [open("total", "monetary", true)],
    );
    expect(response.every((field) => field.passed)).toBe(true);
    expect(response[1]?.value).toBe("1234.56");
    expect(fixture.providerCalls("jev.test")).toHaveLength(2);
    for (const call of fixture.providerCalls("jev.test")) {
      const request = call.body as { state: string };
      expect(request.state).toBe(ocr);
      expect(JSON.stringify(request)).not.toContain("rationale");
    }
    expect(groundedWindow(ocr, "invented rationale")).toBeNull();
  });
  it("does not send ungrounded values to Jev and does not recheck unchanged L2 picks", async () => {
    fixture = new Fixture();
    const previous: Candidate[] = [
      { field: "correspondent", value: 1, passed: true, confidence: 0.99 },
    ];
    const result = await gate(
      fixture.ctx,
      "Acme GmbH",
      [
        { field: "correspondent", value: 1, evidenceQuote: "Acme GmbH", confidence: 0.9 },
        { field: "custom:total", value: "12.00", evidenceQuote: "not present", confidence: 1 },
      ],
      previous,
      fixture.catalog,
      [open("total", "monetary", true)],
    );
    expect(result.map((field) => field.passed)).toEqual([true, false]);
    expect(fixture.providerCalls("jev.test")).toHaveLength(0);
  });
  it("maps select labels, enforces 128 characters, and rejects invalid types", async () => {
    fixture = new Fixture();
    const fields = [
      { field: "custom:category", value: "A", evidenceQuote: "A", confidence: 1 },
      { field: "custom:invoice_number", value: "x".repeat(129), evidenceQuote: "A", confidence: 1 },
      { field: "custom:paid", value: "yes", evidenceQuote: "A", confidence: 1 },
    ];
    const result = await gate(fixture.ctx, "A", fields, [], fixture.catalog, [
      open("category", "select"),
      open("invoice_number", "string"),
      open("paid", "boolean"),
    ]);
    expect(result[0]).toMatchObject({ value: "option-a", passed: true });
    expect(result.slice(1).every((field) => !field.passed)).toBe(true);
  });
  it("adds the missing URL scheme and rejects unusable URLs", () => {
    expect(parseUrl("www.acme.test/a")).toBe("https://www.acme.test/a");
    expect(parseUrl("http://acme.test")).toBe("http://acme.test");
    for (const value of [
      "javascript:alert(1)",
      "kein link",
      "acme",
      `https://a.test/${"x".repeat(200)}`,
    ])
      expect(parseUrl(value)).toBeNull();
  });
  it("accepts long text beyond 128 characters up to the configured length", async () => {
    fixture = new Fixture();
    const value = "Zeile ".repeat(60).trim();
    const field = { field: "custom:invoice_number", value, evidenceQuote: value, confidence: 1 };
    const run = (maxLength?: number) =>
      gate(fixture.ctx, value, [field], [], fixture.catalog, [
        { ...open("invoice_number", "longtext"), maxLength },
      ]);
    expect((await run())[0]).toMatchObject({ value, passed: true });
    expect((await run(100))[0]?.passed).toBe(false);
  });
  it("checks the issue date semantically and rejects dates after the import", async () => {
    fixture = new Fixture();
    const run = (value: string, quote: string) =>
      gate(
        fixture.ctx,
        quote,
        [{ field: "created", value, evidenceQuote: quote, confidence: 1 }],
        [],
        fixture.catalog,
        [],
        "2026-11-21T10:00:00Z",
      );
    expect((await run("2026-11-02", "Berlin, 2. November 2026"))[0]).toMatchObject({
      field: "created",
      value: "2026-11-02",
      passed: true,
      checks: { semantic: { value: true } },
    });
    expect(JSON.stringify(fixture.providerCalls("jev.test")[0]?.body)).toContain(
      "document issue date",
    );
    expect((await run("2026-12-01", "Zahlbar bis 01.12.2026"))[0]).toMatchObject({
      passed: false,
      checks: { reason: "Date is later than the import" },
    });
  });
  it("accepts only storage paths from the catalog", async () => {
    fixture = new Fixture();
    fixture.catalog.storage_paths.push({ id: 7, name: "Finance", path: "finance/{{ title }}" });
    const run = (value: number | string) =>
      gate(
        fixture.ctx,
        "Acme invoice",
        [{ field: "storage_path", value, evidenceQuote: "Acme invoice", confidence: 1 }],
        [],
        fixture.catalog,
        [],
      );
    expect((await run("7"))[0]).toMatchObject({ value: 7, passed: true });
    expect((await run(8))[0]).toMatchObject({ value: null, passed: false });
  });
  it("deduplicates proposed names against normalized catalogs", async () => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      "Acme AG",
      [
        {
          field: "correspondent",
          value: "Acme AG",
          newEntity: { kind: "correspondent", name: "Acme AG" },
          evidenceQuote: "Acme AG",
          confidence: 0.99,
        },
      ],
      [],
      fixture.catalog,
      [],
    );
    expect(result[0]).toMatchObject({ value: 1, passed: true, checks: { deduplicated: true } });
    expect(result[0]?.newEntity).toBeUndefined();
  });
  it("rejects mismatched entity kinds and unsupported custom fields", async () => {
    fixture = new Fixture();
    const result = await gate(
      fixture.ctx,
      "Invoice",
      [
        {
          field: "correspondent",
          value: "Invoice",
          evidenceQuote: "Invoice",
          confidence: 1,
          newEntity: { kind: "tag", name: "Invoice" },
        },
        { field: "custom:unknown", value: "Invoice", evidenceQuote: "Invoice", confidence: 1 },
      ],
      [],
      fixture.catalog,
      [],
    );
    expect(result.every((field) => !field.passed)).toBe(true);
  });
});
describe("Layer 3 request boundary", () => {
  it("includes only applicable fields and rejects extra/duplicate extraction fields", async () => {
    fixture = new Fixture((config) => {
      config.documentTypes.Invoice = { openFields: [open("total", "monetary")], selectFields: [] };
    });
    const classification = await classify(fixture.ctx, document(), fixture.catalog);
    fixture.completions = [
      JSON.stringify({
        fields: [{ field: "custom:other", value: "x", evidenceQuote: "x", confidence: 1 }],
      }),
    ];
    await expect(extract(fixture.ctx, document(), classification, fixture.catalog)).rejects.toThrow(
      "unexpected",
    );
    const request = fixture.providerCalls("cloud.test")[0]?.body as {
      messages: { content: string }[];
    };
    const payload = JSON.parse(request.messages[1]?.content ?? "{}");
    expect(payload.openFields.map((field: OpenField) => field.name)).toEqual(["total"]);
  });
  it("honours document-type routing none", async () => {
    fixture = new Fixture((config) => {
      config.documentTypes.Invoice = {
        llmRouting: "none",
        openFields: [open("total", "monetary")],
        selectFields: [],
      };
    });
    const classification = await classify(fixture.ctx, document(), fixture.catalog);
    expect(await extract(fixture.ctx, document(), classification, fixture.catalog)).toEqual([]);
    expect(fixture.providerCalls("cloud.test")).toHaveLength(0);
  });
});
