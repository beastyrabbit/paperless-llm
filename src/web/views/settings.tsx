import type { Child } from "hono/jsx";
import type { Config } from "../../config/index.js";
import type { Catalog, Entity } from "../../paperless/client.js";
import type { Batch } from "../../pipeline/archive.js";
import { openKinds } from "../../pipeline/fields.js";
import type { Shell } from "../model.js";
import { count, dateText } from "../text.js";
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
  ["Auswahl, bei der das Auswahlmodell sicher genug ist", "wird geschrieben"],
  ["Gelesener Wert, der wörtlich im Text steht und zum Feld passt", "wird geschrieben"],
  ["Unsicherer Wert, oder in Paperless steht etwas anderes", "das Prüfmodell entscheidet"],
  ["Kein vorhandener Typ oder Absender passt", "das Prüfmodell sucht nach und legt ihn sonst an"],
  ["Auch das Prüfmodell ist unsicher", "in Paperless bleibt, was dort steht"],
  ["Du hast einen Wert nach dem Dienst geändert", "dein Wert bleibt immer stehen"],
  ["Mistral kann gerade nicht lesen", "Dokument wartet, es gibt keine andere Texterkennung"],
  ["Ein Dienst antwortet nicht", "Dokument wartet und wird von selbst weiter versucht"],
];
/** Starts one document by its number, whether it was processed before or not. */
function OneDocument() {
  return (
    <form class="filters" method="post" action="/dokumente/bearbeiten">
      <label class="filter">
        <span class="label">Nummer oder Adresse des Dokuments in Paperless</span>
        <input type="text" name="nummer" required autocomplete="off" />
      </label>
      <button class="btn btn-primary" type="submit">
        Dieses Dokument bearbeiten
      </button>
    </form>
  );
}
/** Try single documents first, then release the rest. */
function OldDocuments({ shell, batch }: { shell: Shell; batch?: Batch }) {
  const open = shell.counts.offen;
  if (batch && batch.open > 0)
    return (
      <div class="part-body">
        <Facts
          className="factrow"
          of={[
            ["Läuft gerade", `${batch.finished} von ${batch.size} fertig`],
            ["Gestartet", dateText(batch.started)],
            ["Danach noch offen", open],
          ]}
        />
        <form class="actions" method="post" action="/altbestand/anhalten">
          <a class="btn btn-primary" href="/verlauf">
            Ergebnisse ansehen
          </a>
          <button class="btn" type="submit">
            Anhalten
          </button>
          <p class="actions-note">Was schon läuft, wird noch fertig.</p>
        </form>
      </div>
    );
  if (!open)
    return (
      <div class="part-body">
        <p>Alle Dokumente sind bearbeitet.</p>
      </div>
    );
  return (
    <div class="part-body">
      <p>
        {count(open, "Dokument ist", "Dokumente sind")} noch nicht bearbeitet. Probiere erst
        einzelne aus und sieh dir im Verlauf an, was geschrieben wurde.
      </p>
      <form class="actions" method="post" action="/altbestand/starten">
        <button class="btn" type="submit" name="anzahl" value="1">
          Nächstes Dokument
        </button>
        {open > 10 && (
          <button class="btn" type="submit" name="anzahl" value="10">
            Nächste 10
          </button>
        )}
        <a class="btn" href="/verlauf?stand=offen">
          Selbst aussuchen
        </a>
      </form>
      <details class="applied">
        <summary>Alle freigeben</summary>
        <form class="actions" method="post" action="/altbestand/starten">
          <button class="btn" type="submit" name="anzahl" value={open}>
            Alle {open} bearbeiten
          </button>
          <p class="actions-note">
            Mistral liest dafür jedes Dokument neu und berechnet jede Seite. Vorhandene Werte werden
            korrigiert. Was vorher da stand, zeigt der Verlauf.
          </p>
        </form>
      </details>
    </div>
  );
}
const percent = (value: number) => `${Math.round(value * 100)} Prozent`;
export function SettingsPage({
  config,
  catalog,
  shell,
  services,
  batch,
  notice,
}: {
  config: Config;
  catalog?: Catalog;
  shell: Shell;
  services: ServiceState[];
  batch?: Batch;
  notice?: string;
}) {
  const { thresholds } = config.decision;
  return (
    <Layout
      title="Einstellungen"
      active="einstellungen"
      shell={shell}
      notice={notice}
      lede="Hier startest du den Altbestand. Alles andere steht in der Konfigurationsdatei."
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
        id="altbestand"
        title="Altbestand"
        note="Dokumente aus der Zeit vor diesem Dienst. Neue bearbeitet er von selbst."
      >
        <div class="part-body">
          <OneDocument />
          <OldDocuments shell={shell} batch={batch} />
        </div>
      </Part>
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
      <Part id="rules" title="Wer entscheidet">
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
            ["Dokumenttyp", `ab ${percent(thresholds.documentType)}`],
            ["Tags", `ab ${percent(thresholds.tag)}`],
            ["Gegenprüfung", `ab ${percent(thresholds.semanticCheck)}`],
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
