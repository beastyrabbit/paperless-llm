import type { Change } from "../db/store.js";
import type { OpenKind } from "../pipeline/fields.js";
import { empty, parseJson } from "../util.js";

const zone = "Europe/Berlin";
const format = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: zone, ...options });
const day = format({ day: "2-digit", month: "2-digit", year: "numeric" });
const time = format({ hour: "2-digit", minute: "2-digit" });

/** Today for the reader, wherever the service runs. */
export const isToday = (value: string) => day.format(new Date()) === day.format(new Date(value));
export function dateText(value?: string | null, withTime = true) {
  const date = new Date(value ?? "");
  if (!value || Number.isNaN(date.getTime())) return "noch nie";
  if (!withTime) return day.format(date);
  return `${isToday(value) ? "heute" : day.format(date)}, ${time.format(date)}`;
}
/** 34 s, 4 min 12 s, 2 h 5 min */
export function durationText(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const two = (first: number, unit: string, second: number, small: string) =>
    second ? `${first} ${unit} ${second} ${small}` : `${first} ${unit}`;
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return two(Math.floor(seconds / 60), "min", seconds % 60, "s");
  return two(Math.floor(seconds / 3600), "h", Math.floor((seconds % 3600) / 60), "min");
}
/** "seit 34 s" while it is short, "seit gestern" style dates later. */
export function sinceText(value?: string) {
  if (!value) return "";
  const ms = Date.now() - Date.parse(value);
  return `seit ${ms < 3_600_000 ? durationText(ms) : dateText(value)}`;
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
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (field === "created" || kind === "date") return dateText(raw, false);
  if (kind === "monetary") {
    // Paperless may put the currency in front of the amount.
    const [, currency, amount] = /^([A-Z]{3})?(-?[\d.]+)$/.exec(raw) ?? [];
    if (!amount) return raw;
    return Number(amount).toLocaleString("de-DE", {
      style: "currency",
      currency: currency ?? "EUR",
    });
  }
  if (kind === "float") return Number(raw).toLocaleString("de-DE", { maximumFractionDigits: 20 });
  return raw;
}

export const percent = (value: number) => `${Math.round(value * 100)} %`;
export const technical = (message: string | null) =>
  message ? `Technische Meldung: ${message}` : "ohne nähere Angabe";
interface Checks {
  kind?: OpenKind;
  displayValue?: string;
  created?: boolean;
  previousName?: string;
}
const checksOf = (change: Change) => parseJson<Checks>(change.check_results_json, {});
/** What was written, by its name if it stands for an entry in Paperless. */
export function newText(change: Change): string {
  const { displayValue, kind } = checksOf(change);
  return (
    displayValue ?? valueText(parseJson(change.proposed_value_json, null), change.field_name, kind)
  );
}
export const wasCreated = (change: Change) => checksOf(change).created === true;
/** The passage a value was read from, in one line and without quotation marks. */
export const quoteText = (quote?: string | null) => quote?.replace(/\s+/g, " ").trim() ?? "";
/** What Paperless had before, or nothing if the field was empty. */
export function previousText(change: Change): string | undefined {
  const { previousName, kind } = checksOf(change);
  const original = parseJson<unknown>(change.original_value_json, null);
  if (previousName) return previousName;
  if (original === false || empty(original)) return;
  return valueText(original, change.field_name, kind);
}

const services: Record<string, string> = {
  Decision: "Das Auswahlmodell",
  LLM: "Das Lesemodell",
  Paperless: "Paperless",
};
/** Known technical messages in plain words. Unknown ones are shown as they are. */
export function explain(raw: string): { title: string; text: string } {
  const http = /^(\w+): HTTP (\d+)$/.exec(raw);
  const service = services[/^(\w+):/.exec(raw)?.[1] ?? ""];
  if (http && service && ["401", "402", "403"].includes(http[2] ?? ""))
    return {
      title: `${service} lehnt den Zugang ab`,
      text: `Schlüssel oder Guthaben stimmen nicht (HTTP ${http[2]}). Das Dokument wartet, bis das behoben ist.`,
    };
  if (service && !raw.endsWith("is not JSON"))
    return {
      title: `${service} antwortet nicht`,
      text: "Das Dokument wartet und wird von selbst weiter versucht.",
    };
  const checksum = /Checksum (\w+)/.exec(raw)?.[1];
  if (checksum)
    return {
      title: "Fünf Versuche sind abgebrochen",
      text: `Mistral hat sie vielleicht trotzdem berechnet. Gib erst im Paperless-Container weitere Versuche frei: paperless-ocr-mistral allow ${checksum}. Versuche es danach hier noch einmal.`,
    };
  const found = messages.find(([pattern]) => pattern.test(raw));
  return found
    ? { title: found[1], text: found[2] }
    : { title: "Die Verarbeitung ist gescheitert", text: technical(raw) };
}
const messages: [RegExp, string, string][] = [
  [
    /Paperless did not store/,
    "Paperless hat einen Wert nicht gespeichert",
    "Drei Versuche sind gescheitert. Im Paperless-Log steht meist der Grund.",
  ],
  [
    /budget is used up/,
    "Das Seitenlimit für heute ist erreicht",
    "Weiter geht es nach Mitternacht (UTC), ganz von selbst.",
  ],
  [/Waits for Mistral/, "Wartet auf den Text", "Mistral hat das Dokument noch nicht gelesen."],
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
    /another form than expected|is not JSON/,
    "Ein Dienst gab keine brauchbare Antwort",
    "Drei Versuche sind gescheitert. Ein neuer Versuch macht beim letzten fertigen Schritt weiter.",
  ],
  [
    /requested structure|refused|cut off/,
    "Das Lesemodell gab keine brauchbare Antwort",
    "Drei Versuche sind gescheitert. Ein neuer Versuch macht beim letzten fertigen Schritt weiter.",
  ],
];
