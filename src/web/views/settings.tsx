import type { Child } from "hono/jsx";
import type { Config } from "../../config/index.js";
import type { Catalog, Entity } from "../../paperless/client.js";
import { PAUSE_AT } from "../../pipeline/archive.js";
import { openKinds } from "../../pipeline/fields.js";
import type { Shell } from "../model.js";
import { dateText } from "../text.js";
import { Cells, Empty, Facts, Ledger, Mark, Part } from "./components.js";
import { Layout } from "./layout.js";

export interface ServiceState {
  name: string;
  task: string;
  model: string;
  /** undefined where the key is not kept here. */
  key?: boolean;
  /** undefined before the first contact. */
  health?: { ok: boolean; since: string };
}
function Health({ health }: Pick<ServiceState, "health">) {
  if (!health) return <Mark kind="none">keine Störung bekannt</Mark>;
  if (health.ok) return <Mark kind="ok">erreichbar</Mark>;
  return <Mark kind="fail">gestört seit {dateText(health.since)}</Mark>;
}
export function Services({ services, full }: { services: ServiceState[]; full?: boolean }) {
  const headings = full
    ? ["Dienst", "Aufgabe", "Modell", "Schlüssel", "Stand"]
    : ["Dienst", "Aufgabe", "Stand"];
  const secret = ({ key }: ServiceState) => {
    if (key === undefined) return "liegt in Paperless";
    return key ? (
      <>
        <span class="redacted" aria-hidden="true" />
        <span>gesetzt</span>
      </>
    ) : (
      "fehlt"
    );
  };
  return (
    <Ledger headings={headings}>
      {services.map((service) => {
        const details: Child[] = full
          ? [<code key="model">{service.model}</code>, secret(service)]
          : [];
        return (
          <tr key={service.name}>
            <td class="cell-main">
              <b>{service.name}</b>
            </td>
            <Cells
              headings={headings}
              of={[service.task, ...details, <Health key="health" health={service.health} />]}
            />
          </tr>
        );
      })}
    </Ledger>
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
const fieldHeadings = ["Feld", "Art in Paperless", "Gefüllt durch", "Gilt für"];
function Fields({ config, catalog }: { config: Config; catalog: Catalog }) {
  const all = "jedes Dokument";
  const rows: string[][] = [
    ["Dokumenttyp", `Auswahl aus ${catalog.document_types.length}`, "Auswahlmodell", all],
    ["Absender", `Auswahl aus ${catalog.correspondents.length}`, "Auswahlmodell", all],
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
  return (
    <Ledger headings={fieldHeadings}>
      {rows.map(([name, ...cells]) => (
        <tr key={name}>
          <td class="cell-main">{name}</td>
          <Cells headings={fieldHeadings} of={cells} />
        </tr>
      ))}
    </Ledger>
  );
}
const ruleHeadings = ["Fall", "Was passiert"];
const rules = [
  ["Auswahl, bei der das Modell sicher genug ist", "wird geschrieben"],
  ["Gelesener Wert, der wörtlich im Text steht und zum Feld passt", "wird geschrieben"],
  ["Wert nicht wörtlich im Text, oder die Gegenprüfung ist unsicher", "wartet unter Prüfen"],
  ["In Paperless steht schon ein Wert von dir", "wartet unter Prüfen, wird nie überschrieben"],
  ["Kein vorhandener Typ oder Absender passt", "zweite Prüfung, danach entscheidest du"],
  ["Mistral kann gerade nicht lesen", "Dokument wartet, es gibt keine andere Texterkennung"],
  ["Ein Dienst antwortet nicht", "Dokument wartet und wird von selbst weiter versucht"],
];
const percent = (value: number) => `${Math.round(value * 100)} Prozent`;
export function SettingsPage({
  config,
  catalog,
  shell,
  services,
}: {
  config: Config;
  catalog?: Catalog;
  shell: Shell;
  services: ServiceState[];
}) {
  const { thresholds } = config.decision;
  return (
    <Layout
      title="Einstellungen"
      active="einstellungen"
      shell={shell}
      lede="Nur zum Lesen. Geändert wird die Konfigurationsdatei, danach startet der Dienst neu."
      summary={
        <Facts
          className="infoblock"
          of={[
            ["Konfiguration", <code key="hash">{shell.configHash.slice(0, 12)}</code>],
            [
              "Paperless abgefragt",
              config.polling.enabled
                ? `alle ${config.polling.intervalMs / 1000} Sekunden`
                : "ausgeschaltet",
            ],
          ]}
        />
      }
    >
      <Part
        id="services"
        title="Dienste"
        note="Hier steht nur, ob ein Schlüssel gesetzt ist, nie der Schlüssel selbst."
      >
        <Services services={services} full />
      </Part>
      <Part
        id="fields"
        title="Was gefüllt wird"
        note="Die Felder kommen aus Paperless. Ein neues Feld dort erscheint hier von selbst."
      >
        {catalog ? (
          <Fields config={config} catalog={catalog} />
        ) : (
          <Empty title="Die Felder lassen sich gerade nicht abrufen." />
        )}
      </Part>
      <Part id="rules" title="Wann geschrieben und wann gefragt wird">
        <Ledger headings={ruleHeadings}>
          {rules.map(([rule, effect]) => (
            <tr key={rule}>
              <td class="cell-main">{rule}</td>
              <Cells headings={ruleHeadings} of={[effect]} />
            </tr>
          ))}
        </Ledger>
      </Part>
      <Part id="limits" title="Schwellen und Grenzen">
        <Facts
          className="factrow"
          of={[
            ["Typ und Absender", `ab ${percent(thresholds.documentType)}`],
            ["Tags", `ab ${percent(thresholds.tag)}`],
            ["Gegenprüfung", `ab ${percent(thresholds.semanticCheck)}`],
            ["Altbestand pausiert", `ab ${PAUSE_AT} Dokumenten bei dir`],
          ]}
        />
      </Part>
      <Part id="raw" title="Rohdaten" note="Für die Fehlersuche. Schlüssel sind nie enthalten.">
        <details class="applied">
          <summary>Geprüfte Konfiguration zeigen</summary>
          <pre class="config-json">{JSON.stringify(config, null, 2)}</pre>
        </details>
      </Part>
    </Layout>
  );
}
