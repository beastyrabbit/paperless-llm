import type { Standing } from "../../pipeline/archive.js";
import type { HistoryRow, LinkRun, Shell } from "../model.js";
import {
  count,
  dateText,
  explain,
  fieldName,
  newText,
  previousText,
  sourceText,
  technical,
} from "../text.js";
import { Cells, Empty, Facts, Ledger, Mark, Part } from "./components.js";
import { Layout } from "./layout.js";

const labels: Record<Standing, string> = {
  fertig: "Fertig",
  laeuft: "In Arbeit",
  text: "Wartet auf Text",
  fehler: "Fehlgeschlagen",
  offen: "Noch nicht bearbeitet",
};
export const isStanding = (value: string): value is Standing => value in labels;
const marks: Record<Standing, string> = {
  fertig: "s-done",
  laeuft: "s-now",
  text: "s-wait",
  fehler: "s-fail",
  offen: "s-todo",
};
export const stepNames = ["Text", "Auswahl", "Typ und Absender", "Felder", "Schreiben"];
export function Steps({ row }: { row: HistoryRow }) {
  return (
    <span class="steps" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((step) => {
        if (step < row.step) return <i key={step} class="s-done" />;
        return <i key={step} class={step === row.step ? marks[row.doc.standing] : "s-todo"} />;
      })}
    </span>
  );
}
function result({ doc, job, written }: HistoryRow) {
  if (doc.standing === "offen") return "noch nichts";
  if (doc.standing === "fertig" && job?.last_error) return "kein Text zu lesen";
  if (doc.standing === "fertig")
    return `${count(written.length, "Feld", "Felder")}, ${dateText(job?.updated_at)}`;
  if (job?.state === "running") return `läuft seit ${dateText(job.updated_at)}`;
  if (job?.next_attempt_at && job.state === "retry_wait")
    return `${count(job.attempts, "Versuch", "Versuche")}, nächster ${dateText(job.next_attempt_at)}`;
  return job?.state === "queued" ? "eingeplant" : `zuletzt ${dateText(job?.updated_at)}`;
}
function Trouble({ row, shell }: { row: HistoryRow; shell: Shell }) {
  const { doc, job } = row;
  if (!job?.last_error || !["fehler", "text", "laeuft"].includes(doc.standing)) return null;
  const { title, text } = explain(job.last_error);
  const failed = doc.standing === "fehler";
  return (
    <div class="run-body">
      <div class={`reason${failed ? "" : " reason-wait"}`}>
        <p class="reason-text">
          <b>{title}</b>
          {text}
        </p>
        <form class="actions" method="post" action={`/verlauf/${job.id}/erneut`}>
          {failed && (
            <a class="btn" href={`${shell.externalUrl}/documents/${doc.id}/details`}>
              In Paperless ansehen
            </a>
          )}
          {["failed", "retry_wait"].includes(job.state) && (
            <button class="btn" type="submit">
              Jetzt versuchen
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
const writtenHeadings = ["Feld", "Wert", "Vorher", "Gelesen aus"];
function Written({ changes }: { changes: HistoryRow["written"] }) {
  return (
    <Ledger headings={writtenHeadings}>
      {changes.map((change) => (
        <tr key={change.id}>
          <td class="cell-main">{fieldName(change.field_name)}</td>
          <Cells
            headings={writtenHeadings}
            of={[newText(change), previousText(change), sourceText(change)]}
          />
        </tr>
      ))}
    </Ledger>
  );
}
function ProcessButton({ id, again }: { id: number; again: boolean }) {
  return (
    <form class="actions" method="post" action={`/dokumente/${id}/bearbeiten`}>
      <button class="btn" type="submit">
        {again ? "Noch einmal bearbeiten" : "Jetzt bearbeiten"}
      </button>
    </form>
  );
}
function Row({ row, shell, open }: { row: HistoryRow; shell: Shell; open: boolean }) {
  const { doc, written } = row;
  const title = doc.title || `Nr. ${doc.id}`;
  const href = `${shell.externalUrl}/documents/${doc.id}/details`;
  const cells = (
    <>
      <span class="run-title">
        <b>{written.length ? title : <a href={href}>{title}</a>}</b>
        <small>Nr. {doc.id}</small>
      </span>
      <span>{dateText(doc.added, false)}</span>
      <span class="run-steps">
        <Steps row={row} />
        {labels[doc.standing]}{" "}
        {doc.standing !== "fertig" && (
          <span class="step-of">({Math.min(row.step + 1, 5)} von 5)</span>
        )}
      </span>
      <span class="run-result">{result(row)}</span>
    </>
  );
  const idle = doc.standing === "offen" || doc.standing === "fertig";
  if (!written.length)
    return (
      <div class="run">
        <div class="run-grid">{cells}</div>
        {idle && (
          <div class="run-body">
            <ProcessButton id={doc.id} again={doc.standing === "fertig"} />
          </div>
        )}
        <Trouble row={row} shell={shell} />
      </div>
    );
  return (
    <>
      <details class="run" open={open}>
        <summary class="run-grid">{cells}</summary>
        <div class="run-body">
          <Written changes={written} />
          <p>
            <a href={href}>In Paperless öffnen</a>. Dort kannst du jeden Wert ändern, der Dienst
            lässt ihn dann stehen.
          </p>
          {idle && <ProcessButton id={doc.id} again={doc.standing === "fertig"} />}
        </div>
      </details>
      <Trouble row={row} shell={shell} />
    </>
  );
}
const linkHeadings = ["Lauf", "Geprüft", "Verknüpft", "Passt nicht", "Stand"];
function LinkRuns({ runs }: { runs: LinkRun[] }) {
  return (
    <Part
      id="linkruns"
      title="Verknüpfungen"
      note="Verbindet Dokumente, die dieselbe Nummer nennen."
    >
      <Ledger headings={linkHeadings}>
        {runs.map(({ job, report }) => (
          <tr key={job.id}>
            <td class="cell-main">{dateText(job.created_at)}</td>
            <Cells
              headings={linkHeadings}
              of={[
                report ? count(report.documents, "Dokument", "Dokumente") : "noch nichts",
                report?.linked ?? 0,
                report?.rejected ?? 0,
                job.state === "failed" ? (
                  <Mark kind="fail">{technical(job.last_error)}</Mark>
                ) : (
                  <Mark kind={job.state === "done" ? "ok" : "none"}>
                    {job.state === "done" ? "fertig" : "läuft oder eingeplant"}
                  </Mark>
                ),
              ]}
            />
          </tr>
        ))}
      </Ledger>
    </Part>
  );
}
export interface HistoryData {
  shell: Shell;
  rows: HistoryRow[];
  runs: LinkRun[];
  today: number;
  filter: { standing?: Standing; query: string; limit: number };
}
const filters: Standing[] = ["text", "laeuft", "fehler", "fertig", "offen"];
export function HistoryPage({ data, notice }: { data: HistoryData; notice?: string }) {
  const { shell, rows, filter } = data;
  const more = new URLSearchParams({
    stand: filter.standing ?? "",
    q: filter.query,
    anzahl: String(filter.limit + 50),
  });
  return (
    <Layout
      title="Verlauf"
      active="verlauf"
      shell={shell}
      // One document that is being worked on. Longer lists would jump while someone reads them.
      refresh={
        rows.length === 1 && ["laeuft", "text"].includes(rows[0]?.doc.standing ?? "")
          ? { from: `/verlauf?${new URLSearchParams({ q: filter.query })}`, every: 5 }
          : undefined
      }
      notice={notice}
      lede="Wo jedes Dokument steht, was geschrieben wurde und woran es hängt."
      summary={
        <Facts
          className="infoblock"
          of={[
            ["Heute fertig", data.today],
            ["Wartet auf Text", shell.counts.text],
            ["Fehlgeschlagen", shell.counts.fehler],
          ]}
        />
      }
    >
      <Part
        id="runs"
        title="Dokumente"
        wide
        note={`Die fünf Kästchen sind ${stepNames.slice(0, 4).join(", ")} und ${stepNames[4]}.`}
      >
        <form class="filters" method="get" action="/verlauf">
          <fieldset class="filter">
            <legend class="label">Stand</legend>
            <div class="seg">
              <label>
                <input type="radio" name="stand" value="" checked={!filter.standing} />
                <span>Alle</span>
              </label>
              {filters.map((standing) => (
                <label key={standing}>
                  <input
                    type="radio"
                    name="stand"
                    value={standing}
                    checked={filter.standing === standing}
                  />
                  <span>
                    {labels[standing]} {shell.counts[standing]}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <label class="filter filter-grow">
            <span class="label">Titel, Absender oder Nummer</span>
            <input type="search" name="q" value={filter.query} />
          </label>
          <button class="btn" type="submit">
            Filtern
          </button>
        </form>
        {rows.length ? (
          <div class="runs">
            <div class="runs-head run-grid" aria-hidden="true">
              <span>Dokument</span>
              <span>Eingang</span>
              <span>Stand</span>
              <span>Ergebnis</span>
            </div>
            {rows.map((row) => (
              <Row key={row.doc.id} row={row} shell={shell} open={rows.length === 1} />
            ))}
          </div>
        ) : (
          <Empty title="Kein Dokument passt zu dieser Auswahl." />
        )}
        {rows.length === filter.limit && (
          <p class="run-more">
            <a href={`/verlauf?${more}`}>Weitere 50 laden</a>
          </p>
        )}
      </Part>
      {data.runs.length > 0 && <LinkRuns runs={data.runs} />}
    </Layout>
  );
}
