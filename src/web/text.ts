import type { Change } from "../db/store.js";
import type { OpenKind } from "../pipeline/fields.js";
import { parseJson } from "../util.js";

const zone = "Europe/Berlin";
const format = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: zone, ...options });
const day = format({ day: "2-digit", month: "2-digit", year: "numeric" });
const time = format({ hour: "2-digit", minute: "2-digit" });

export function dateText(value?: string | null, withTime = true) {
  const date = new Date(value ?? "");
  if (!value || Number.isNaN(date.getTime())) return "noch nie";
  if (!withTime) return day.format(date);
  const today = day.format(new Date()) === day.format(date);
  return `${today ? "heute" : day.format(date)}, ${time.format(date)}`;
}
export const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("de-DE")} ${n === 1 ? one : many}`;

const names: Record<string, string> = {
  title: "Titel",
  created: "Datum",
  document_type: "Dokumenttyp",
  correspondent: "Absender",
  storage_path: "Speicherpfad",
};
export function fieldName(field: string) {
  if (field.startsWith("tag:")) return `Tag ${field.slice(4)}`;
  if (field.startsWith("link:")) return "Verknüpfung";
  return names[field] ?? field.replace(/^custom:/, "");
}
export function valueText(value: unknown, field: string, kind?: OpenKind): string {
  if (value === null || value === undefined || value === "") return "kein Wert";
  if (typeof value === "boolean") return value ? "ja" : "nein";
  if (field === "created" || kind === "date") return dateText(String(value), false);
  if (kind === "monetary") {
    // Paperless may put the currency in front of the amount.
    const [, currency, amount] = /^([A-Z]{3})?(-?[\d.]+)$/.exec(String(value)) ?? [];
    if (!amount) return String(value);
    return Number(amount).toLocaleString("de-DE", {
      style: "currency",
      currency: currency ?? "EUR",
    });
  }
  if (kind === "float") return Number(value).toLocaleString("de-DE", { maximumFractionDigits: 20 });
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

interface Checks {
  humanConflict?: boolean;
  candidatePassed?: boolean;
  typeValid?: boolean;
  grounded?: boolean;
  valueInQuote?: boolean;
  semantic?: { value: boolean; confidence: number };
  threshold?: number;
  reason?: string;
}
const percent = (value: number) => `${Math.round(value * 100)} Prozent`;
const reasons: Record<string, string> = {
  "Date is later than the import":
    "Das Datum liegt nach dem Eingang des Dokuments und kann nicht stimmen.",
  "Only the second check chose this entry":
    "Nur die zweite Prüfung hat diesen Eintrag gewählt, die erste war sich nicht sicher.",
  "Two checks agree":
    "Beide Prüfungen wählen diesen Eintrag, die Textstelle ließ sich aber nicht bestätigen.",
  "The document does not say enough": "Aus dem Dokument geht das nicht hervor. Bitte wähle selbst.",
  "Unknown entry": "Die Prüfung nannte einen Eintrag, den es nicht gibt. Bitte wähle selbst.",
  "No answer": "Die Prüfung gab keine Antwort. Bitte wähle selbst.",
};
const namedReasons: [RegExp, (name: string) => string][] = [
  [
    /^You decided this for (.+)$/,
    (name) =>
      `Für „${name}“ hast du schon einmal diesen Eintrag gewählt. Die Textstelle ließ sich aber nicht bestätigen.`,
  ],
  [
    /^The document says (.+)$/,
    (name) => `Im Dokument steht „${name}“. Der Eintrag in Paperless heißt etwas anders.`,
  ],
  [
    /^You rejected the name (.+) before$/,
    (name) => `Den Namen „${name}“ hast du schon einmal abgelehnt. Bitte wähle selbst.`,
  ],
];
export const technical = (message: string | null) =>
  message ? `Technische Meldung: ${message}` : "ohne nähere Angabe";
function reasonText(reason: string) {
  for (const [pattern, text] of namedReasons) {
    const name = pattern.exec(reason)?.[1];
    if (name) return text(name);
  }
  return reasons[reason] ?? technical(reason);
}
/** One sentence that says why a value was not written. */
export function whyHeld(change: Change): string {
  const checks = parseJson<Checks>(change.check_results_json, {});
  if (change.status === "failed")
    return "Paperless hat das Schreiben nicht bestätigt. Sieh dir das Dokument an, bevor du entscheidest.";
  if (
    checks.humanConflict &&
    ["null", "false", '""'].includes(change.original_value_json ?? "null")
  )
    return "Der Dienst hatte das schon einmal eingetragen, und in Paperless wurde es wieder entfernt.";
  if (checks.humanConflict)
    return "In Paperless steht schon ein anderer Wert. Den überschreibt der Dienst nie von selbst.";
  if (checks.reason) return reasonText(checks.reason);
  if (checks.typeValid === false) return "Der Wert passt nicht zur Art des Feldes.";
  if (checks.grounded === false) return "Die Textstelle steht so nicht im Dokument.";
  if (checks.valueInQuote === false) return "Der Wert steht nicht in der genannten Textstelle.";
  if (checks.semantic)
    return "Die Gegenprüfung ist nicht sicher, ob das der richtige von mehreren Werten ist.";
  return "Die Auswahl war nicht sicher genug.";
}
export interface CheckLine {
  passed: boolean;
  title: string;
  detail?: string;
}
export function checkLines(change: Change): CheckLine[] {
  const checks = parseJson<Checks>(change.check_results_json, {});
  const lines: CheckLine[] = [];
  if (checks.grounded !== undefined)
    lines.push({ passed: checks.grounded, title: "Textstelle wörtlich gefunden" });
  if (checks.typeValid !== undefined)
    lines.push({ passed: checks.typeValid, title: "Passt zur Art des Feldes" });
  if (checks.valueInQuote !== undefined)
    lines.push({ passed: checks.valueInQuote, title: "Wert steht in der Textstelle" });
  if (checks.semantic)
    lines.push({
      passed: checks.semantic.value && checks.candidatePassed === true,
      title: "Gegenprüfung der Bedeutung",
      detail: `${percent(checks.semantic.confidence)} für ${checks.semantic.value ? "richtig" : "falsch"}`,
    });
  if (change.confidence !== null && checks.threshold !== undefined)
    lines.push({
      passed: change.confidence >= checks.threshold,
      title: "Sicherheit der Auswahl",
      detail: `${percent(change.confidence)}, nötig sind ${percent(checks.threshold)}`,
    });
  return lines;
}
export function sourceText(change: Change): string {
  if (change.evidence_quote) return `„${change.evidence_quote.replace(/\s+/g, " ").trim()}“`;
  if (change.confidence !== null) return `Auswahl, ${percent(change.confidence)}`;
  return "zusammengefasst aus dem Dokument";
}

const services: Record<string, string> = {
  Decision: "Das Auswahlmodell",
  LLM: "Das Lesemodell",
  Paperless: "Paperless",
};
/** Known technical messages in plain words. Unknown ones are shown as they are. */
export function explain(message: string | null): { title: string; text: string } {
  const raw = message ?? "";
  const http = /^(\w+): HTTP (\d+)$/.exec(raw);
  const service = services[/^(\w+):/.exec(raw)?.[1] ?? ""];
  if (http && service && ["401", "402", "403"].includes(http[2] ?? ""))
    return {
      title: `${service} lehnt den Zugang ab`,
      text: `Schlüssel oder Guthaben stimmen nicht (HTTP ${http[2]}). Das Dokument wartet, bis das behoben ist.`,
    };
  if (service)
    return {
      title: `${service} antwortet nicht`,
      text: "Das Dokument wartet und wird von selbst weiter versucht.",
    };
  const found = messages.find(([pattern]) => pattern.test(raw));
  return found
    ? { title: found[1], text: found[2] }
    : { title: "Die Verarbeitung ist gescheitert", text: technical(raw) };
}
const messages: [RegExp, string, string][] = [
  [
    /found no text|OCR blank/,
    "Mistral hat gelesen, aber keine Schrift gefunden",
    "Vermutlich eine leere Seite oder ein Foto. Sieh dir den Scan an. Ohne Text gilt das Dokument als fertig, seine Felder bleiben leer.",
  ],
  [
    /budget is used up/,
    "Das Seitenlimit für heute ist erreicht",
    "Weiter geht es nach Mitternacht (UTC), ganz von selbst.",
  ],
  [
    /attempts broke off/,
    "Fünf Versuche sind abgebrochen",
    "Mistral hat sie vielleicht trotzdem berechnet. Weitere Versuche musst du im Paperless-Container freigeben: paperless-ocr-mistral allow, dazu die Prüfsumme aus dem Text des Dokuments.",
  ],
  [
    /broke off/,
    "Die Verbindung zu Mistral ist abgebrochen",
    "Der nächste Versuch wartet etwas, weil dieser vielleicht berechnet wurde.",
  ],
  [
    /could not be reached|HTTP 5\d\d|HTTP 429/,
    "Mistral OCR antwortet nicht",
    "Das Original liegt sicher in Paperless, nur der Text fehlt noch. Der Dienst versucht es jede Stunde wieder.",
  ],
  [
    /HTTP 40[123]|API_KEY/,
    "Mistral OCR lehnt den Zugang ab",
    "Der Schlüssel in Paperless fehlt oder stimmt nicht. Danach geht es von selbst weiter.",
  ],
  [
    /could not be prepared|HTTP 4\d\d|50 MB/,
    "Mistral kann diese Datei nicht lesen",
    "Sie ist beschädigt, geschützt oder zu groß. Ein neuer Versuch hilft nur, wenn sich die Datei ändert.",
  ],
  [
    /no text for this document/,
    "Paperless hat noch keinen Text",
    "Der Dienst hat Paperless gebeten, das Dokument mit Mistral zu lesen.",
  ],
  [
    /not readable/,
    "Der Text ist nicht lesbar",
    "Der Scan ergibt nur Zeichensalat. Scanne das Dokument neu oder fülle die Felder in Paperless aus.",
  ],
  [
    /requested structure|refused|cut off/,
    "Das Lesemodell gab keine brauchbare Antwort",
    "Drei Versuche sind gescheitert. Ein neuer Versuch macht beim letzten fertigen Schritt weiter.",
  ],
];
