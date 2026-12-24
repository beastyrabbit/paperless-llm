import { afterEach, describe, expect, it } from "vitest";
import type { Proposal } from "../src/db/store.js";
import { type Decisions, decide, NONE, UNCLEAR } from "../src/pipeline/decide.js";
import { createdField, extract, type Reading } from "../src/pipeline/extract.js";
import type { OpenKind } from "../src/pipeline/fields.js";
import { gate, groundedRange, parseDate, parseMoney, parseUrl } from "../src/pipeline/gate.js";
import { ocrState } from "../src/pipeline/ocrState.js";
import { resolve } from "../src/pipeline/resolve.js";
import { nearest, normalize, options } from "../src/pipeline/shortlist.js";
import type { DecisionQuestion } from "../src/providers/decisions.js";
import { document, Fixture, respond } from "./helpers.js";

let fixture: Fixture;
afterEach(() => fixture?.close());
const asked = (index = 0) =>
  Object.values(
    (
      fixture.providerCalls("decision.test")[index]?.body as {
        questions: Record<string, DecisionQuestion>;
      }
    ).questions,
  );
const find = (result: Decisions, name: string) => result.fields.find(({ field }) => field === name);
const isSender = ({ instructions }: DecisionQuestion) => instructions.startsWith("Who issued");
const isType = ({ instructions }: DecisionQuestion) => instructions.startsWith("What type");

const reading = (
  kind: OpenKind,
  value: Reading["value"],
  quote: string | null,
  field = "custom:x",
): Reading => ({ field: { field, kind, description: "X", customFieldId: 5 }, value, quote });

describe("OCR state", () => {
  it.each([
    ["Rechnung", "ready"],
    ["", "pending"],
    ["[OCR pending: the daily page budget is used up (3 of 3 pages)]", "pending"],
    ["[OCR blocked: Mistral answered HTTP 422]\n", "blocked"],
    ["[OCR blank]", "blank"],
    ["[OCR pending] und Text", "ready"],
  ])("reads %j as %s", (content, state) => expect(ocrState(content).state).toBe(state));
});
describe("decisions", () => {
  it("asks everything about a document in one request", async () => {
    fixture = new Fixture((config) => {
      config.tags.curated = { finance: "Money matters" };
      config.fields.category = { description: "Kind of cost", ignore: false };
    });
    fixture.catalog.storage_paths.push({ id: 7, name: "Finance", path: "finance/{{ title }}" });
    fixture.decide = (question) =>
      question.type === "choice" ? [Object.keys(question.criteria)[0] ?? ""] : 0.99;
    const result = await decide(fixture.ctx, document(), fixture.catalog);
    expect(fixture.providerCalls("decision.test")).toHaveLength(1);
    expect(result).toMatchObject({ readable: true, open: [] });
    expect(find(result, "document_type")).toMatchObject({ value: 2, passed: true });
    expect(find(result, "correspondent")).toMatchObject({ value: 1, passed: true });
    expect(find(result, "storage_path")).toMatchObject({ value: 7, passed: true });
    expect(find(result, "custom:category")).toMatchObject({ value: "option-a", passed: true });
    expect(find(result, "custom:paid")).toMatchObject({ value: true, passed: true });
    expect(find(result, "tag:finance")).toMatchObject({ value: true, checks: { tagId: 20 } });
    const texts = asked().map(({ instructions }) => instructions);
    expect(texts.some((text) => text.includes("Money matters"))).toBe(true);
    expect(texts.some((text) => text.startsWith("Kind of cost"))).toBe(true);
    // Neither service tags nor tags the document already has.
    expect(texts.filter((text) => text.startsWith("Does the tag"))).toHaveLength(1);
  });
  it("asks for the sender and never offers the owner of the archive", async () => {
    fixture = new Fixture((config) => {
      config.owner.names = ["Erika Muster"];
    });
    fixture.catalog.correspondents.push({ id: 9, name: "Erika  MUSTER" });
    await decide(fixture.ctx, document(), fixture.catalog);
    const sender = asked().find(isSender);
    expect(sender?.instructions).toContain("usually Erika Muster");
    expect(sender?.type === "choice" && Object.keys(sender.criteria)).toEqual(["1", NONE, UNCLEAR]);
  });
  it.each([
    [NONE, 0.99, { kind: "document_type" }],
    [UNCLEAR, 0.99, { kind: "document_type" }],
    ["2", 0.6, { kind: "document_type", guess: 2 }],
  ])("leaves the type open for %s at %s", async (option, confidence, expected) => {
    fixture = new Fixture();
    const original = fixture.decide;
    fixture.decide = (question) => (isType(question) ? [option, confidence] : original(question));
    const result = await decide(fixture.ctx, document(), fixture.catalog);
    expect(result.open).toEqual([expected]);
    expect(find(result, "document_type")).toBeUndefined();
  });
  it("trusts the type in Paperless and questions a sender only when it is sure", async () => {
    fixture = new Fixture();
    const doc = document(1, { document_type: 2, correspondent: 5 });
    const original = fixture.decide;
    fixture.decide = (question) => (isSender(question) ? ["1", 0.6] : original(question));
    const unsure = await decide(fixture.ctx, doc, fixture.catalog);
    expect(asked().some(isType)).toBe(false);
    expect(unsure.open).toEqual([]);
    expect(find(unsure, "correspondent")).toBeUndefined();
    fixture.decide = original;
    expect(find(await decide(fixture.ctx, doc, fixture.catalog), "correspondent")?.value).toBe(1);
  });
  it("treats an unanswered question as undecided", async () => {
    fixture = new Fixture();
    fixture.fail = (url) =>
      url.host === "decision.test"
        ? respond({ model: "m", answers: {}, usage: { input_tokens: 1, output_tokens: 0 } })
        : undefined;
    const result = await decide(fixture.ctx, document(), fixture.catalog);
    expect(result.open).toEqual([{ kind: "document_type" }, { kind: "correspondent" }]);
    expect(result.fields).toEqual([]);
    const amount = { ...reading("monetary", "5,00", "Betrag 5,00 EUR") };
    const [checked] = await gate(fixture.ctx, document(1, { content: "Betrag 5,00 EUR" }), [
      amount,
    ]);
    expect(checked?.passed).toBe(false);
  });
  it("recognises text that is only noise", async () => {
    fixture = new Fixture();
    const original = fixture.decide;
    fixture.decide = (question) =>
      question.instructions.startsWith("Is this text mostly readable") ? 0.02 : original(question);
    expect((await decide(fixture.ctx, document(), fixture.catalog)).readable).toBe(false);
  });
});
describe("catalog check", () => {
  const open = [{ kind: "correspondent" as const }, { kind: "document_type" as const, guess: 2 }];
  const run = (answers: Record<string, unknown>) => {
    fixture.llm.catalog_check = () => answers;
    return resolve(fixture.ctx, document(), fixture.catalog, open);
  };
  const quote = "Acme GmbH";
  it("does not call the language model when everything is settled", async () => {
    fixture = new Fixture();
    expect(await resolve(fixture.ctx, document(), fixture.catalog, [])).toEqual([]);
    expect(fixture.calls).toHaveLength(0);
  });
  it("accepts an existing entry only if both models chose it and the quote is real", async () => {
    fixture = new Fixture();
    const existing = (id: number, text = quote) => ({
      decision: "existing",
      id,
      name: null,
      quote: text,
    });
    const both = await run({ correspondent: existing(1), document_type: existing(2) });
    expect(both.map(({ value, passed }) => [value, passed])).toEqual([
      [1, false],
      [2, true],
    ]);
    const invented = await run({ document_type: existing(2, "not in the text") });
    expect(invented[1]).toMatchObject({ value: 2, passed: false });
    const unknown = await run({ document_type: existing(77) });
    expect(unknown[1]).toMatchObject({ value: 2, passed: false });
  });
  it("proposes a new name with its nearest neighbours but never creates it", async () => {
    fixture = new Fixture();
    fixture.catalog.document_types.push({ id: 4, name: "Rechnungen" });
    const added = (name: string) => ({ decision: "new", id: null, name, quote });
    const result = await run({ document_type: added("Rechnung"), correspondent: added("Acme AG") });
    expect(result[1]).toMatchObject({
      value: "Rechnung",
      passed: false,
      newEntity: { kind: "document_type", name: "Rechnung" },
      checks: { nearest: [{ id: 4, name: "Rechnungen" }] },
    });
    // Same name apart from the legal form: shown as the existing entry, for a person to confirm.
    expect(result[0]).toMatchObject({ value: 1, passed: false });
    expect(result[0]?.newEntity).toBeUndefined();
    expect(fixture.calls.some(({ url }) => url.host === "paperless.test")).toBe(false);
  });
  it("remembers what a person decided for a name", async () => {
    fixture = new Fixture((config) => {
      config.owner.names = ["Erika Muster"];
    });
    const insert = fixture.db.prepare(
      "INSERT INTO proposals(id,entity_kind,dedup_key,payload_json,status,created_at) VALUES(?,'correspondent',?,?,?,'t')",
    );
    insert.run(
      "a",
      "new:correspondent:acme shop gmbh",
      JSON.stringify({ createdId: 1 }),
      "approved",
    );
    insert.run("b", "new:correspondent:werbung", "{}", "rejected" satisfies Proposal["status"]);
    const added = (name: string) => ({
      correspondent: { decision: "new", id: null, name, quote },
    });
    expect((await run(added("ACME Shop GmbH")))[0]).toMatchObject({ value: 1, passed: true });
    // Another legal form is another company.
    const other = (await run(added("ACME Shop AG")))[0];
    expect(other).toMatchObject({ value: "ACME Shop AG", passed: false });
    expect((await run(added("Werbung")))[0]).toMatchObject({ value: null, passed: false });
    expect((await run(added("Erika Muster")))[0]).toMatchObject({ value: null, passed: false });
  });
});
describe("extraction request", () => {
  it("takes the fields from Paperless and demands a strict schema", async () => {
    fixture = new Fixture((config) => {
      config.fields = {
        total: { description: "Gross amount", ignore: false },
        invoice_number: { documentTypes: ["Invoice"], ignore: false },
        invoice_date: { ignore: true },
      };
    });
    fixture.catalog.custom_fields.push({ id: 200, name: "related", data_type: "documentlink" });
    fixture.llm.document_fields = () => ({
      title: "Rechnung Strom",
      "Gross amount": { value: "1.234,56", quote: "Total 1.234,56 EUR" },
    });
    const run = (type?: string) => extract(fixture.ctx, document(), fixture.catalog, { type });
    const result = await run("Invoice");
    expect(result.title).toBe("Rechnung Strom");
    expect(result.readings.map(({ field }) => field.field)).toEqual([
      "created",
      "custom:total",
      "custom:invoice_number",
    ]);
    expect(result.readings[1]).toMatchObject({ value: "1.234,56" });
    expect((await run("Letter")).readings).toHaveLength(2);
    const { response_format } = fixture.providerCalls("cloud.test")[0]?.body as {
      response_format: { json_schema: { strict: boolean; schema: Record<string, unknown> } };
    };
    const { strict, schema } = response_format.json_schema;
    expect(strict).toBe(true);
    expect(schema).toMatchObject({
      additionalProperties: false,
      required: ["f0", "f1", "f2", "title"],
      properties: { f1: { additionalProperties: false, required: ["value", "quote"] } },
    });
  });
});
describe("value checks", () => {
  const run = (item: Reading, content = item.quote ?? "") =>
    gate(fixture.ctx, document(1, { content }), [item]);

  it.each([
    ["monetary", "1.234,56 EUR", "Gesamt 1.234,56 €", "1234.56"],
    ["monetary", "1234", "Gesamt 1.234 €", "1234.00"],
    ["monetary", "9999", "Gesamt 91234 €", null],
    ["float", 1234.5, "Wert 1.234,50", 1234.5],
    ["float", 119, "Summe 119,00", 119],
    ["integer", 1234, "Anzahl 1.234", 1234],
    ["integer", 1234, "Anzahl 91234", null],
    ["string", "RE-1", "Nummer RE-12", null],
    ["date", "2026-01-02", "Berlin, den 2. Januar 2026", "2026-01-02"],
    ["date", "2026-01-02", "Datum 3.1.2026", null],
    ["date", "2026-01-02", "Nr. 12.1.2026", null],
    ["string", "Invoice 123", "INVOICE\n   123", "Invoice 123"],
    ["string", "RE-1", "| Nummer | **RE-1** |", "RE-1"],
    ["string", "x".repeat(129), "x".repeat(129), null],
    ["longtext", "Apfel 2\nBirne 1", "| Apfel | 2 |\n| Birne | 1 |", "Apfel 2\nBirne 1"],
    ["longtext", "Apfel 2\nKiwi 1", "| Apfel | 2 |\n| Birne | 1 |", null],
    ["url", "acme.test/pay", "Unter www.x.test oder acme.test/pay.", "https://acme.test/pay"],
    ["url", "https://acme.test", "Mail an info@acme.test", null],
    ["url", "https://acme.test", "siehe acme.test/pay", null],
  ] as const)("reads %s %j from %j as %j", async (kind, value, quote, expected) => {
    fixture = new Fixture();
    const [result] = await run(reading(kind, value, quote));
    if (expected === null) expect(result?.passed).toBe(false);
    else expect(result).toMatchObject({ value: expected, passed: true });
  });
  it("holds a value whose quote is not in the document and drops absent values", async () => {
    fixture = new Fixture();
    const invented = await run(reading("string", "RE-1", "Nummer RE-1"), "Nummer RE-2");
    expect(invented[0]).toMatchObject({ passed: false, checks: { grounded: false } });
    expect(await run(reading("string", null, null), "Text")).toEqual([]);
    expect(await run(reading("string", "", ""), "Text")).toEqual([]);
  });
  it("does not accept a passage that cuts a number", async () => {
    fixture = new Fixture();
    const cut = [
      [345, "345", "Units: 12345"],
      [345, "345", "Saldo -345"],
      [345, "345", "Summe 12.345"],
      [345, "345", "Saldo:-345"],
      [12, "Menge 12", "Menge 12,5"],
      [12, "Menge 12,", "Menge 12,5"],
    ] as const;
    for (const [value, quote, content] of cut)
      expect((await run(reading("integer", value, quote), content))[0]?.passed).toBe(false);
    const again = await run(reading("integer", 345, "345"), "Nr. 12345, Menge 345.");
    expect(again[0]?.passed).toBe(true);
    const part = await run(reading("string", "0012", "0012"), "RE-2026-0012");
    expect(part[0]?.passed).toBe(true);
  });
  it("asks once whether dates and amounts mean the right thing", async () => {
    fixture = new Fixture();
    fixture.decide = (question) => (question.instructions.includes('"2026-11-01"') ? 0.1 : 0.99);
    const content = "Rechnung vom 01.11.2026, Betrag 5,00 EUR, Nr. RE-1";
    const result = await gate(fixture.ctx, document(1, { content }), [
      { field: createdField, value: "2026-11-01", quote: "Rechnung vom 01.11.2026" },
      reading("monetary", "5,00", "Betrag 5,00 EUR"),
      reading("string", "RE-1", "Nr. RE-1"),
    ]);
    expect(result.map(({ passed }) => passed)).toEqual([false, true, true]);
    expect(fixture.providerCalls("decision.test")).toHaveLength(1);
    expect(asked()).toHaveLength(2);
  });
  it("reads the end of a period as a date, not as a negative number", async () => {
    fixture = new Fixture();
    const end = reading("date", "2025-12-31", "31.12.2025");
    expect((await run(end, "Zeitraum 01.01.-31.12.2025"))[0]?.passed).toBe(true);
  });
  it("checks the meaning of every date", async () => {
    fixture = new Fixture();
    fixture.decide = () => 0.1;
    const due = reading("date", "2026-11-01", "Zahlbar bis 01.11.2026");
    expect((await run(due))[0]?.passed).toBe(false);
  });
  it("rejects an issue date after the import", async () => {
    fixture = new Fixture();
    const item = { field: createdField, value: "2026-12-01", quote: "Zahlbar bis 01.12.2026" };
    expect((await run(item))[0]).toMatchObject({
      passed: false,
      checks: { typeValid: false, reason: "Date is later than the import" },
    });
  });
  it("finds quotes across markup and line breaks", () => {
    const source = "A\n| **Gesamt** |  5 |\nB";
    const range = groundedRange(source, "Gesamt 5");
    expect(range && source.slice(range.start, range.end)).toBe("Gesamt** |  5");
    expect(groundedRange(source, "Gesamt 6")).toBeNull();
    expect(groundedRange(source, " * ")).toBeNull();
  });
  it.each([
    ["21.11.2026", "2026-11-21"],
    ["3. März 2026", "2026-03-03"],
    ["1. Dez. 2026", "2026-12-01"],
    ["5.1.26", "2026-01-05"],
    ["31.02.2026", null],
    ["11/21/2026", null],
  ])("parses date %s", (input, expected) => expect(parseDate(input)).toBe(expected));
  it.each([
    ["1,234.56 USD", "1234.56"],
    ["-42,50 €", "-42.50"],
    ["12oops", null],
    ["1,234", null],
  ])("parses money %s", (input, expected) => expect(parseMoney(input)).toBe(expected));
  it("rejects unusable URLs", () => {
    for (const value of [
      "javascript:alert(1)",
      "kein link",
      "acme",
      "https://a.test/".padEnd(201, "x"),
    ])
      expect(parseUrl(value)).toBeNull();
  });
});
describe("names", () => {
  const entities = Array.from({ length: 300 }, (_, index) => ({
    id: index,
    name: `Firma ${index}`,
  }));
  it("offers the whole list while it fits and otherwise what the text mentions", () => {
    expect(options("", entities.slice(0, 253))).toHaveLength(253);
    const offered = options("Rechnung von Firma 299", entities);
    expect(offered).toHaveLength(253);
    expect(offered[0]?.id).toBe(299);
  });
  it("finds similar names", () => {
    expect(normalize("Müller GmbH")).toBe(normalize("Mueller AG"));
    const types = ["Rechnungen", "Vertrag", "Berechnung"].map((name, id) => ({ id, name }));
    expect(nearest("Rechnung", types)[0]?.name).toBe("Rechnungen");
    expect(nearest("Rechnung", types).some(({ name }) => name === "Vertrag")).toBe(false);
  });
});
