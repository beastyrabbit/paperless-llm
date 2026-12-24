import type { PaperlessDocument } from "../paperless/client.js";
import type { DecisionQuestion } from "../providers/decisions.js";
import type { Candidate, Context } from "./context.js";
import type { Reading } from "./extract.js";
import type { OpenField } from "./fields.js";

/** Table bars, emphasis and headings of OCR Markdown are layout, not content. */
const isMarkup = (char: string) => "|*#`".includes(char);

/** Text without markup and with single spaces, plus where each character came from. */
function plain(text: string) {
  let value = "";
  const origin: number[] = [];
  let gap = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    if (isMarkup(char) || /\s/.test(char)) {
      gap = value.length > 0;
      continue;
    }
    if (gap) {
      value += " ";
      origin.push(index);
      gap = false;
    }
    value += char;
    origin.push(index);
  }
  return { value, origin };
}
/** True if a passage that starts or ends here cuts a number, like 345 in 12345 or in -345. */
function splitsNumber(text: string, position: number) {
  const left = text.slice(Math.max(0, position - 2), position);
  const right = text.slice(position, position + 2);
  if (/^\d/.test(right)) return /(?:\d|\d[.,]|(?:^|[^\p{L}\p{N}.])[-+])$/u.test(left);
  return /^[.,]\d/.test(right) && /\d$/.test(left);
}
export function groundedRange(text: string, quote: string): { start: number; end: number } | null {
  const source = plain(text);
  const needle = plain(quote).value;
  let index = needle ? source.value.indexOf(needle) : -1;
  const cut = (start: number) =>
    splitsNumber(source.value, start) || splitsNumber(source.value, start + needle.length);
  while (index !== -1 && cut(index)) index = source.value.indexOf(needle, index + 1);
  if (index === -1) return null;
  const last = source.origin[index + needle.length - 1] ?? 0;
  return { start: source.origin[index] ?? 0, end: last + 1 };
}

const months = [
  ["januar", "january", "jan", "jänner"],
  ["februar", "february", "feb"],
  ["märz", "maerz", "march", "mär", "mar"],
  ["april", "apr"],
  ["mai", "may"],
  ["juni", "june", "jun"],
  ["juli", "july", "jul"],
  ["august", "aug"],
  ["september", "sept", "sep"],
  ["oktober", "october", "okt", "oct"],
  ["november", "nov"],
  ["dezember", "december", "dez", "dec"],
];
const monthNames = months
  .flat()
  .sort((a, b) => b.length - a.length)
  .join("|");
const numericDate = String.raw`(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4}|\d{2})`;
const namedDate = String.raw`(\d{1,2})\.?\s?(${monthNames})\.?\s?(\d{4})`;
const anyDate = new RegExp(
  String.raw`(?<![\d.])(?:\d{4}-\d{2}-\d{2}|${numericDate}|${namedDate})(?!\d)`,
  "gi",
);
function isoDate(text: string): string {
  const numeric = new RegExp(`^${numericDate}$`).exec(text);
  if (numeric) return joinDate(numeric[3], numeric[2], numeric[1]);
  const named = new RegExp(`^${namedDate}$`).exec(text);
  if (!named) return text;
  const month = months.findIndex((names) => names.includes(named[2] ?? "")) + 1;
  return joinDate(named[3], String(month), named[1]);
}
const joinDate = (year = "", month = "", day = "") =>
  `${year.padStart(4, "20")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
export function parseDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const iso = isoDate(value.trim().toLowerCase());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const date = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}
/** Returns an http(s) URL Paperless accepts, adding the scheme a printed address omits. */
export function parseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const url = /^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`;
  if (/\s/.test(url) || url.length > 200 || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return ["http:", "https:"].includes(parsed.protocol) && parsed.hostname.includes(".")
    ? url
    : null;
}
export function parseMoney(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let text = String(value)
    .replace(/EUR|USD|GBP|€|\$|£/gi, "")
    .replace(/\s/g, "");
  if (/^-?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{1,2}$/.test(text))
    text = text.replace(/\./g, "").replace(",", ".");
  else if (/^-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{1,2}$/.test(text)) text = text.replace(/,/g, "");
  else if (!/^-?\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const amount = Number(text);
  return Number.isFinite(amount) && Math.abs(amount) < 10_000_000_000 ? amount.toFixed(2) : null;
}
const text = (value: unknown, limit: number) => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed.length <= limit ? trimmed : null;
};
/** The value as Paperless stores it, or null if it does not fit the field. */
const parsers: Record<OpenField["kind"], (value: unknown) => unknown> = {
  string: (value) => text(value, 128),
  longtext: (value) => text(value, 10_000),
  url: parseUrl,
  date: parseDate,
  monetary: parseMoney,
  integer: (value) =>
    Number.isInteger(value) && Math.abs(value as number) <= 2_147_483_647 ? value : null,
  float: (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
};

const lower = (value: string) => plain(value).value.toLowerCase();
function numberForms(value: number, monetary: boolean): Set<string> {
  const forms = new Set([String(value)]);
  for (const locale of ["de-DE", "en-US"])
    for (const useGrouping of [true, false])
      for (const digits of monetary && !Number.isInteger(value) ? [2] : [0, 1, 2])
        forms.add(
          new Intl.NumberFormat(locale, {
            useGrouping,
            minimumFractionDigits: digits,
            maximumFractionDigits: monetary ? 2 : 20,
          }).format(value),
        );
  return forms;
}
function numberInQuote(value: number, monetary: boolean, quote: string) {
  const forms = numberForms(value, monetary);
  return [...quote.matchAll(/[-+]?\d+(?:[.,]\d+)*/g)].some(([match]) => forms.has(match));
}
const bareUrl = (url: string) =>
  url
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[.,;:/]{1,9}$/, "");
/** Whether the text contains the value as a whole, not RE-1 because it contains RE-12. */
function containsWord(text: string, value: string) {
  const joined = (left = "", right = "") =>
    /[\p{L}\p{N}]/u.test(left) && /[\p{L}\p{N}]/u.test(right);
  for (let index = text.indexOf(value); index !== -1; index = text.indexOf(value, index + 1)) {
    const end = index + value.length;
    if (!joined(text[index - 1], text[index]) && !joined(text[end - 1], text[end])) return true;
  }
  return false;
}
function valueInQuote(value: unknown, kind: OpenField["kind"], quote: string): boolean {
  switch (kind) {
    case "string":
      return containsWord(lower(quote), lower(String(value)));
    case "longtext":
      return String(value)
        .split("\n")
        .every((line) => lower(quote).includes(lower(line)));
    case "date":
      return [...quote.matchAll(anyDate)].some(([match]) => parseDate(match) === value);
    case "url":
      return quote
        .split(/[\s<>"|()]+/)
        .some((part) => part !== "" && bareUrl(part) === bareUrl(String(value)));
    default:
      return numberInQuote(Number(value), kind === "monetary", quote);
  }
}
function check(doc: PaperlessDocument, { field, value, quote }: Reading): Candidate {
  const parsed = parsers[field.kind](value);
  const checks: Record<string, unknown> = {
    customFieldId: field.customFieldId,
    typeValid: parsed !== null,
    grounded: Boolean(quote && groundedRange(doc.content, quote)),
    valueInQuote: Boolean(quote && parsed !== null && valueInQuote(parsed, field.kind, quote)),
  };
  // A document cannot be issued after it was filed.
  if (field.field === "created" && typeof parsed === "string" && parsed > doc.added.slice(0, 10)) {
    checks.typeValid = false;
    checks.reason = "Date is later than the import";
  }
  return {
    field: field.field,
    value: parsed ?? value,
    passed: checks.typeValid === true && checks.grounded === true && checks.valueInQuote === true,
    evidenceQuote: quote,
    checks,
  };
}
/** Fields for which a document often contains several values that look right. */
function meaningQuestion({ field }: Reading, value: unknown): DecisionQuestion | undefined {
  if (!["monetary", "float", "date"].includes(field.kind)) return;
  return {
    type: "noul",
    instructions: `${field.description}. Is ${JSON.stringify(value)} the right value for this in the document, and not another date or amount?`,
  };
}
/** Accepts a reading only if the document says it. Absent values lead to no candidate at all. */
export async function gate(
  ctx: Context,
  doc: PaperlessDocument,
  readings: Reading[],
): Promise<Candidate[]> {
  const present = readings.filter(({ value }) => value !== null && value !== "");
  const candidates = present.map((reading) => check(doc, reading));
  const questions = Object.fromEntries(
    candidates.flatMap((candidate, index) => {
      const question =
        candidate.passed && meaningQuestion(present[index] as Reading, candidate.value);
      return question ? [[`q${index}`, question]] : [];
    }),
  );
  if (!Object.keys(questions).length) return candidates;
  const answers = await ctx.decisions.decide(doc.content, questions);
  const threshold = ctx.config.decision.thresholds.semanticCheck;
  return candidates.map((candidate, index) => {
    if (!(`q${index}` in questions)) return candidate;
    // No answer is no confirmation.
    const answer = answers[`q${index}`] ?? { value: "no", confidence: 0 };
    const value = answer.value === "yes";
    return {
      ...candidate,
      passed: value && answer.confidence >= threshold,
      checks: { ...candidate.checks, semantic: { value, confidence: answer.confidence } },
    };
  });
}
