import type { Config } from "../../config/index.js";
import type { Batch, Standing } from "../../pipeline/archive.js";
import type { HistoryRow, LinkRun, Shell } from "../model.js";
import { count, dateText, explain, technical } from "../text.js";
import { Alert, Cells, Empty, Facts, Ledger, Part } from "./components.js";
import { Steps, stepNames } from "./history.js";
import { Layout } from "./layout.js";
import { type ServiceState, Services } from "./settings.js";

export interface OverviewData {
  shell: Shell;
  batch?: Batch;
  running?: HistoryRow;
  recent: HistoryRow[];
  link?: LinkRun;
  links: Config["documentLinks"];
  trouble?: { reason: string; since: string; next: string; n: number };
  services: ServiceState[];
  polling: boolean;
  today: number;
}
const DAY = 86_400_000;
const standings: { key: Standing; name: string; fill: string; href: string }[] = [
  { key: "fertig", name: "Fertig", fill: "done", href: "/verlauf?stand=fertig" },
  { key: "laeuft", name: "In Arbeit", fill: "work", href: "/verlauf?stand=laeuft" },
  { key: "text", name: "Wartet auf Text", fill: "ocr", href: "/verlauf?stand=text" },
  { key: "fehler", name: "Fehlgeschlagen", fill: "fail", href: "/verlauf?stand=fehler" },
  { key: "offen", name: "Noch nicht bearbeitet", fill: "todo", href: "/verlauf?stand=offen" },
];
const notes: Record<Standing, string> = {
  fertig: "alles Lesbare steht in Paperless",
  laeuft: "läuft oder ist eingeplant",
  text: "Mistral hat sie noch nicht gelesen",
  fehler: "kommt ohne dich nicht weiter",
  offen: "Altbestand, startest du selbst",
};
function Stock({ shell }: { shell: Shell }) {
  const { counts, total } = shell;
  const present = standings.filter(({ key }) => counts[key] > 0);
  return (
    <section class={`stand${shell.unavailable ? " stale" : ""}`} aria-labelledby="h-bestand">
      <div class="stand-head">
        <h2 id="h-bestand">Bestand</h2>
        <p>{count(total, "Dokument", "Dokumente")} in Paperless</p>
      </div>
      <div
        class="stand-bar"
        role="img"
        aria-label={standings.map(({ key, name }) => `${name} ${counts[key]}`).join(", ")}
      >
        {present.map(({ key, fill, name }) => (
          <span
            key={key}
            class={`stand-seg fill-${fill}`}
            style={`flex:${counts[key]} 0 0`}
            title={`${name}: ${counts[key]}`}
          />
        ))}
      </div>
      <ul class="stand-key">
        {standings.map(({ key, name, fill, href }) => (
          <li key={key}>
            <a class="stand-item" href={href}>
              <span class="stand-n">{counts[key].toLocaleString("de-DE")}</span>
              <span class="stand-name">
                <span class={`swatch fill-${fill}`} aria-hidden="true" />
                {name}
              </span>
              <span class="stand-note">{notes[key]}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
function Backfill({ shell, batch }: { shell: Shell; batch?: Batch }) {
  const open = shell.counts.offen;
  if (!open && !batch?.open) return null;
  return (
    <Part
      id="altbestand"
      title="Altbestand"
      note="Neue Dokumente bearbeitet der Dienst von selbst, alte erst, wenn du sie startest."
    >
      <div class="part-body">
        <p>
          {count(open, "Dokument ist", "Dokumente sind")} noch nicht bearbeitet.
          {batch && batch.open > 0 && ` Gerade läuft: ${batch.finished} von ${batch.size} fertig.`}
        </p>
        <div class="actions">
          <a class="btn" id="altbestand-link" href="/einstellungen#h-altbestand">
            Altbestand steuern
          </a>
        </div>
      </div>
    </Part>
  );
}
const recentHeadings = ["Dokument", "Typ", "Absender", "Geschrieben", "Fertig"];
function Recent({ rows, shell }: { rows: HistoryRow[]; shell: Shell }) {
  return (
    <Part id="recent" title="Zuletzt fertig" wide>
      {rows.length ? (
        <Ledger headings={recentHeadings}>
          {rows.map(({ doc, written, job }) => (
            <tr key={doc.id}>
              <td class="cell-main">
                <a href={`${shell.externalUrl}/documents/${doc.id}/details`}>
                  {doc.title || `Nr. ${doc.id}`}
                </a>
              </td>
              <Cells
                headings={recentHeadings}
                of={[
                  doc.document_type ?? "ohne Typ",
                  doc.correspondent ?? "ohne Absender",
                  count(written.length, "Feld", "Felder"),
                  dateText(job?.updated_at),
                ]}
              />
            </tr>
          ))}
        </Ledger>
      ) : (
        <Empty title="Noch ist kein Dokument fertig." />
      )}
    </Part>
  );
}
function linkResult(run?: LinkRun) {
  if (!run) return "steht noch aus";
  const { report, job } = run;
  if (report) return `${report.linked} verknüpft, ${report.rejected} passten nicht`;
  return technical(job.last_error);
}
function Links({ link, config }: { link?: LinkRun; config: Config["documentLinks"] }) {
  const ran = link && !["queued", "running"].includes(link.job.state) ? link : undefined;
  const next = ran && Date.parse(ran.job.created_at) + config.intervalDays * DAY;
  return (
    <Part
      id="linkjob"
      title="Verknüpfungen"
      note="Verbindet Dokumente, die dieselbe Nummer nennen und zusammengehören."
    >
      <div class="part-body">
        {config.enabled ? (
          <>
            <Facts
              className="factrow"
              of={[
                ["Letzter Lauf", ran ? dateText(ran.job.created_at) : "noch keiner"],
                ["Ergebnis", linkResult(ran)],
                ["Nächster Lauf", next ? dateText(new Date(next).toISOString()) : "in Kürze"],
              ]}
            />
            <form class="actions" method="post" action="/verknuepfung/lauf">
              <button class="btn" type="submit" id="verknuepfung-lauf">
                Jetzt ausführen
              </button>
            </form>
          </>
        ) : (
          <p>
            Ausgeschaltet. Einschalten kannst du sie unter <code>documentLinks</code> in der
            Konfiguration.
          </p>
        )}
      </div>
    </Part>
  );
}
function headline(shell: Shell): { title: string; lede: string } {
  const { counts, total } = shell;
  if (!total)
    return { title: "Willkommen", lede: "Der Dienst liest gerade ein, was in Paperless liegt." };
  if (counts.fehler)
    return {
      title: "Einige Dokumente hängen",
      lede: `${count(counts.fehler, "Dokument kommt", "Dokumente kommen")} nicht von selbst weiter.`,
    };
  const working = counts.laeuft + counts.text;
  if (working)
    return {
      title: "Der Dienst arbeitet",
      lede: `${count(working, "Dokument ist", "Dokumente sind")} in Arbeit. Du musst nichts tun.`,
    };
  return {
    title: counts.offen ? "Gerade nichts zu tun" : "Alles erledigt",
    lede: "Neue Dokumente bearbeitet der Dienst von selbst.",
  };
}
export function OverviewPage({ data, notice }: { data: OverviewData; notice?: string }) {
  const { shell, running, trouble } = data;
  const problem = trouble && explain(trouble.reason);
  return (
    <Layout
      {...headline(shell)}
      active="uebersicht"
      shell={shell}
      notice={notice}
      refresh={{ from: "/", every: 30 }}
      action={
        shell.counts.fehler > 0 && (
          <a class="btn btn-primary" id="fehler-ansehen" href="/verlauf?stand=fehler">
            Ansehen
          </a>
        )
      }
      summary={
        <Facts
          className="infoblock"
          of={[
            ["Heute fertig", data.today],
            ["Altbestand offen", shell.counts.offen],
            ["Stand", dateText(shell.synced)],
          ]}
        />
      }
    >
      {!data.polling && (
        <Alert kind="warn" title="Der Dienst ist ausgeschaltet">
          Er bearbeitet nichts, bis <code>polling.enabled</code> in der Konfiguration eingeschaltet
          ist.
        </Alert>
      )}
      {trouble && problem && (
        <Alert kind="warn" title={problem.title}>
          {count(trouble.n, "Dokument wartet", "Dokumente warten")} seit {dateText(trouble.since)}{" "}
          auf Text. {problem.text} <a href="/verlauf?stand=text">Wartende ansehen</a>
        </Alert>
      )}
      <Stock shell={shell} />
      {running && (
        <Part id="now" title="Gerade">
          <p class="state-line">
            <Steps row={running} />
            <a href={`${shell.externalUrl}/documents/${running.doc.id}/details`}>
              {running.doc.title || `Nr. ${running.doc.id}`}
            </a>
            <small class="step-of">
              Schritt {running.step + 1} von 5: {stepNames[running.step]}
            </small>
          </p>
        </Part>
      )}
      <Backfill shell={shell} batch={data.batch} />
      <Recent rows={data.recent} shell={shell} />
      <Links link={data.link} config={data.links} />
      <Part id="services" title="Dienste">
        <Services services={data.services} />
      </Part>
    </Layout>
  );
}
