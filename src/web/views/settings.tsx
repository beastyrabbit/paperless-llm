import type { Child } from "hono/jsx";
import type { Config } from "../../config/index.js";
import type { Catalog, Entity } from "../../paperless/client.js";
import { openKinds } from "../../pipeline/fields.js";
import type { LinkRun, Shell } from "../model.js";
import { count, dateText, percent, technical } from "../text.js";
import { Action, Value, Values } from "./components.js";
import { Layout } from "./layout.js";

function Part({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  children?: Child;
}) {
  return (
    <section class="part" id={id} aria-labelledby={`h-${id}`}>
      <h2 id={`h-${id}`}>{title}</h2>
      {note && <p class="quiet">{note}</p>}
      {children}
    </section>
  );
}
/** Becomes a list on a narrow screen, so every cell carries its heading. */
function Table({ headings, rows }: { headings: string[]; rows: Child[][] }) {
  return (
    <table>
      <thead>
        <tr>
          {headings.map((heading) => (
            <th key={heading} scope="col">
              {heading}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells) => (
          <tr key={String(cells[0])}>
            {cells.map((cell, index) => (
              <td key={headings[index]} data-label={headings[index]}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
export interface ServiceState {
  name: string;
  task: string;
  model: string;
  /** undefined where the key is not kept here. */
  key?: boolean;
  /** undefined before the first contact. */
  health?: { ok: boolean; since: string };
}
function healthText({ health }: ServiceState) {
  if (!health) return "keine Störung bekannt";
  return health.ok ? "erreichbar" : `gestört seit ${dateText(health.since)}`;
}
function keyText({ key }: ServiceState) {
  if (key === undefined) return "liegt in Paperless";
  return key ? "gesetzt" : "fehlt";
}
function Services({ services }: { services: ServiceState[] }) {
  return (
    <Table
      headings={["Dienst", "Aufgabe", "Modell", "Schlüssel", "Stand"]}
      rows={services.map((service) => [
        service.name,
        service.task,
        <code key="model">{service.model}</code>,
        keyText(service),
        <span key="state" class={service.health?.ok === false ? "bad" : undefined}>
          {healthText(service)}
        </span>,
      ])}
    />
  );
}
const kinds: Record<string, string> = {
  string: "Text, bis 128 Zeichen",
  longtext: "langer Text",
  url: "Internetadresse",
  date: "Datum",
  monetary: "Betrag",
  integer: "ganze Zahl",
  float: "Zahl",
  boolean: "Ja oder Nein",
  select: "Auswahl",
  documentlink: "Verknüpfung",
};
function filledBy(config: Config, field: Entity) {
  const { name, data_type } = field;
  if (config.fields[name]?.ignore) return "bleibt dir überlassen";
  if (data_type === "documentlink")
    return config.documentLinks.fields[name] ? "Verknüpfungslauf" : "wird nicht gefüllt";
  return (openKinds as readonly (string | undefined)[]).includes(data_type)
    ? "Lesemodell"
    : "Auswahlmodell";
}
function Fields({ config, catalog }: { config: Config; catalog: Catalog }) {
  const all = "jedes Dokument";
  const rows: string[][] = [
    ["Dokumenttyp", `Auswahl aus ${catalog.document_types.length}`, "Auswahlmodell", all],
    ["Absender", `Suche in ${catalog.correspondents.length}`, "Lesemodell", all],
    ["Tags", `Auswahl aus ${catalog.tags.length}`, "Auswahlmodell", all],
    ["Speicherpfad", `Auswahl aus ${catalog.storage_paths.length}`, "Auswahlmodell", all],
    ["Titel", "Text", "Lesemodell", all],
    ["Datum", "Datum", "Lesemodell", all],
    ...catalog.custom_fields.map((field) => [
      field.name,
      kinds[field.data_type ?? ""] ?? "unbekannt",
      filledBy(config, field),
      config.fields[field.name]?.ignore
        ? "–"
        : (config.fields[field.name]?.documentTypes?.join(", ") ?? all),
    ]),
  ];
  return <Table headings={["Feld", "Art in Paperless", "Gefüllt durch", "Gilt für"]} rows={rows} />;
}
const rules = [
  ["Auswahl, bei der das Auswahlmodell sicher genug ist", "wird geschrieben"],
  ["Gelesener Wert, der wörtlich im Text steht und zum Feld passt", "wird geschrieben"],
  ["Unsicherer Wert, oder in Paperless steht etwas anderes", "das Prüfmodell entscheidet"],
  ["Kein vorhandener Typ oder Absender passt", "das Prüfmodell sucht nach und legt ihn sonst an"],
  ["Auch das Prüfmodell ist unsicher", "in Paperless bleibt, was dort steht"],
  ["Du hast einen Wert nach dem Dienst geändert", "dein Wert bleibt immer stehen"],
  ["Mistral kann gerade nicht lesen", "Dokument wartet, es gibt keine andere Texterkennung"],
  ["Ein Dienst antwortet nicht", "Dokument wartet und wird von selbst weiter versucht"],
];
const DAY = 86_400_000;
function linkResult({ job, report }: LinkRun) {
  if (report)
    return `${count(report.documents, "Dokument", "Dokumente")} geprüft, ${report.linked} verknüpft, ${report.rejected} passten nicht`;
  return job.state === "failed" ? technical(job.last_error) : "läuft oder ist eingeplant";
}
function Links({ config, runs }: { config: Config["documentLinks"]; runs: LinkRun[] }) {
  const last = runs.find(({ job }) => ["done", "failed"].includes(job.state));
  // A failed run is repeated the next day.
  const days = last?.job.state === "failed" ? 1 : config.intervalDays;
  const next = last && Date.parse(last.job.created_at) + days * DAY;
  if (!config.enabled)
    return (
      <p>
        Ausgeschaltet. Einschalten kannst du sie unter <code>documentLinks</code> in der
        Konfiguration.
      </p>
    );
  return (
    <>
      <Values>
        {runs.map((run) => (
          <Value key={run.job.id} name={dateText(run.job.created_at)}>
            {linkResult(run)}
          </Value>
        ))}
        <Value name="Nächster Lauf">
          {next ? dateText(new Date(next).toISOString()) : "in Kürze"}, wenn die Automatik an ist
        </Value>
      </Values>
      <Action to="/verknuepfung/lauf">Jetzt ausführen</Action>
    </>
  );
}
export function SettingsPage({
  config,
  catalog,
  shell,
  services,
  runs,
  notice,
}: {
  config: Config;
  catalog?: Catalog;
  shell: Shell;
  services: ServiceState[];
  runs: LinkRun[];
  notice?: string;
}) {
  const { thresholds } = config.decision;
  return (
    <Layout title="Einstellungen" active="einstellungen" shell={shell} notice={notice}>
      <h1>Einstellungen</h1>
      <p class="lead">
        Hier siehst du, womit der Dienst arbeitet. Ändern kannst du es in der Konfigurationsdatei.
      </p>
      <Part id="dienste" title="Dienste" note="Vom Schlüssel steht hier nur, ob er gesetzt ist.">
        <Services services={services} />
      </Part>
      <Part
        id="felder"
        title="Was gefüllt wird"
        note="Die Felder kommen aus Paperless. Ein neues Feld dort erscheint hier von selbst."
      >
        {catalog ? (
          <Fields config={config} catalog={catalog} />
        ) : (
          <p>Die Felder lassen sich gerade nicht abrufen.</p>
        )}
      </Part>
      <Part id="regeln" title="Wer entscheidet">
        <Table headings={["Fall", "Was passiert"]} rows={rules} />
      </Part>
      <Part id="schwellen" title="Wie sicher das Auswahlmodell sein muss">
        <Values>
          <Value name="Dokumenttyp">{percent(thresholds.documentType)}</Value>
          <Value name="Tags">{percent(thresholds.tag)}</Value>
          <Value name="Beträge und Daten">{percent(thresholds.semanticCheck)}</Value>
        </Values>
      </Part>
      <Part
        id="verknuepfungen"
        title="Verknüpfungen"
        note="Verbindet Dokumente, die dieselbe Nummer nennen und zusammengehören."
      >
        <Links config={config.documentLinks} runs={runs} />
      </Part>
      <Part id="rohdaten" title="Rohdaten" note="Für die Fehlersuche, ohne Schlüssel.">
        <details>
          <summary>Geprüfte Konfiguration zeigen</summary>
          <pre>{JSON.stringify(config, null, 2)}</pre>
        </details>
        <p class="quiet">
          Version {process.env.APP_VERSION ?? "0.1.0"}, Konfiguration{" "}
          <code>{shell.configHash.slice(0, 12)}</code>
        </p>
      </Part>
    </Layout>
  );
}
