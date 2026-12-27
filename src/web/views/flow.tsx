import type { Standing } from "../../pipeline/archive.js";
import { durationOf, type Run, type Shell, steps } from "../model.js";
import { count, dateText, durationText, explain, sinceText } from "../text.js";
import { Action, Icon, Live, Sheet } from "./components.js";
import { Layout } from "./layout.js";
import { RunList, titleOf } from "./overview.js";

const names: Record<Standing, string> = {
  fehler: "hängt",
  laeuft: "in Arbeit",
  liest: "in Arbeit",
  wartet: "warten",
  fertig: "fertig",
  offen: "nicht gestartet",
};
const unfinished: Standing[] = ["fehler", "laeuft", "liest", "wartet"];
export interface FlowFilter {
  /** Only the documents nobody has started yet. */
  open: boolean;
  query: string;
  limit: number;
}
export interface FlowData {
  shell: Shell;
  runs: Run[];
  filter: FlowFilter;
  today: number;
}
/** What happens to an unfinished document, in one short line and one that explains it. */
export function situation(run: Run): { now: string; more: string } {
  const { doc, position, since, reason, job, ocr } = run;
  const step = steps[position - 1];
  const next = steps[position]?.name;
  const why = reason ? explain(reason) : undefined;
  if (doc.standing === "fehler")
    return {
      now: `Hängt bei „${step?.name}“ ${sinceText(since)}`,
      more: why ? `${why.title}. ${why.text}` : "",
    };
  if (doc.standing === "laeuft")
    return {
      now: `${step?.name} läuft ${sinceText(since)}`,
      more: next ? `Danach: ${next}.` : "Danach ist es fertig.",
    };
  if (doc.standing === "liest")
    return {
      now:
        ocr?.state === "running" ? `Mistral liest ${sinceText(since)}` : "Geht gleich an Mistral",
      more: "Danach: Auswahl, sobald es an der Reihe ist.",
    };
  const again = (ocr?.state === "retry_wait" ? ocr : job)?.next_attempt_at;
  if (why)
    return {
      now: why.title,
      more: again ? `${why.text} Nächster Versuch ${dateText(again)}.` : why.text,
    };
  if (position > 1) return { now: `Als Nächstes: ${step?.name}`, more: "Der Text ist da." };
  return { now: `In der Schlange ${sinceText(since)}`, more: "Startet, sobald Platz ist." };
}
/** The line for one document: the entrance and the five steps. */
function Way({ run }: { run: Run }) {
  return (
    <span class="way" aria-hidden="true">
      {[0, ...steps.map((_, index) => index + 1)].map((place) => (
        <span key={place} class={place < run.position ? "place place-done" : "place"}>
          {place === run.position && <Sheet standing={run.doc.standing} />}
        </span>
      ))}
    </span>
  );
}
function Row({ run }: { run: Run }) {
  const { doc, job, ocr } = run;
  const { now, more } = situation(run);
  const retry = (ocr?.state === "retry_wait" ? ocr : job)?.id;
  const known = [doc.document_type, doc.correspondent].filter(Boolean).join(", ");
  return (
    <li class={`trip trip-${doc.standing}`}>
      <div class="trip-doc">
        <a href={`/dokumente/${doc.id}`}>
          <span class="nr">Nr. {doc.id}</span> <b>{titleOf(run)}</b>
        </a>
        {known && <span class="sub">{known}</span>}
      </div>
      <Way run={run} />
      <div class="trip-state">
        <b>{now}</b>
        <span>{more}</span>
        {doc.standing === "fehler" && retry && (
          <Action to={`/laeufe/${retry}/erneut`}>
            <Icon name="again" />
            Noch einmal versuchen
          </Action>
        )}
      </div>
    </li>
  );
}
function Group({
  id,
  title,
  runs,
  total,
}: {
  id: string;
  title: string;
  runs: Run[];
  total: number;
}) {
  if (!runs.length) return null;
  return (
    <section class={`group group-${id}`} id={id} aria-labelledby={`h-${id}`}>
      <h2 id={`h-${id}`}>
        {title} <span>{total.toLocaleString("de-DE")}</span>
      </h2>
      <ol>
        {runs.map((run) => (
          <Row key={run.doc.id} run={run} />
        ))}
      </ol>
      {total > runs.length && (
        <p class="quiet">
          Gezeigt werden die ersten {runs.length}. Mit der Suche findest du jedes.
        </p>
      )}
    </section>
  );
}
function OpenDocuments({ runs, total }: { runs: Run[]; total: number }) {
  if (!runs.length) return null;
  return (
    <section class="group" id="offen" aria-labelledby="h-offen">
      <h2 id="h-offen">
        Nicht gestartet <span>{total.toLocaleString("de-DE")}</span>
      </h2>
      <ol class="list list-action">
        {runs.map((run) => (
          <li key={run.doc.id}>
            <span class="time">{dateText(run.doc.added, false)}</span>
            <span class="who">
              <b>
                <span class="nr">Nr. {run.doc.id}</span>{" "}
                <a href={`/dokumente/${run.doc.id}`}>{titleOf(run)}</a>
              </b>
              <span>{run.doc.correspondent ?? "ohne Absender"}</span>
            </span>
            <Action to={`/dokumente/${run.doc.id}/bearbeiten`}>Starten</Action>
          </li>
        ))}
      </ol>
    </section>
  );
}
const took = (run: Run) => {
  const ms = durationOf(run);
  return ms === undefined ? "" : durationText(ms);
};
export function FlowPage({ data, notice }: { data: FlowData; notice?: string }) {
  const { shell, runs, filter } = data;
  const { counts } = shell;
  const searching = filter.query !== "";
  const of = (...standings: Standing[]) =>
    runs.filter(({ doc }) => standings.includes(doc.standing));
  const total = (...standings: Standing[]) =>
    searching ? of(...standings).length : standings.reduce((sum, key) => sum + counts[key], 0);
  const address = (limit: number) =>
    `/ablauf?${new URLSearchParams({
      ...(filter.open && { stand: "offen" }),
      ...(searching && { q: filter.query }),
      anzahl: String(limit),
    })}`;
  const done = of("fertig");
  const moving = counts.laeuft + counts.liest + counts.wartet > 0;
  const more = filter.open || searching ? runs.length : done.length;
  return (
    <Layout title="Ablauf" active="ablauf" shell={shell} notice={notice}>
      <div class="page-head">
        <h1>Ablauf</h1>
        <form class="search" method="get" action="/ablauf">
          {filter.open && <input type="hidden" name="stand" value="offen" />}
          <label class="hidden" for="suche">
            Dokument suchen
          </label>
          <input
            id="suche"
            type="search"
            name="q"
            value={filter.query}
            placeholder="Nummer, Titel oder Absender"
          />
          <button class="btn" type="submit">
            Suchen
          </button>
        </form>
      </div>
      <Live
        from={address(filter.limit)}
        every={moving && !searching && !filter.open ? 5 : undefined}
      >
        <nav class="chips" aria-label="Zustände">
          {counts.fehler > 0 && (
            <a class="chip chip-stuck" href="/ablauf#haengt">
              <b>{counts.fehler}</b> {names.fehler}
            </a>
          )}
          <a class="chip" href="/ablauf#arbeit">
            <b>{counts.laeuft + counts.liest}</b> {names.laeuft}
          </a>
          <a class="chip" href="/ablauf#wartet">
            <b>{counts.wartet}</b> {names.wartet}
          </a>
          <a class="chip" href="/ablauf#fertig">
            <b>{counts.fertig}</b> {names.fertig}
          </a>
          <a
            class="chip"
            href="/ablauf?stand=offen"
            aria-current={filter.open ? "page" : undefined}
          >
            <b>{counts.offen}</b> {names.offen}
          </a>
        </nav>
        {of(...unfinished).length > 0 && (
          <div class="plan">
            <div class="plan-head" aria-hidden="true">
              <span class="plan-start">Eingang</span>
              {steps.map(({ key, name }, index) => (
                <span key={key}>
                  <i>{index + 1}</i>
                  {name}
                </span>
              ))}
            </div>
            <Group id="haengt" title="Hängt" runs={of("fehler")} total={total("fehler")} />
            <Group
              id="arbeit"
              title="In Arbeit"
              runs={of("laeuft", "liest")}
              total={total("laeuft", "liest")}
            />
            <Group id="wartet" title="Wartet" runs={of("wartet")} total={total("wartet")} />
          </div>
        )}
        {!runs.length && (
          <p class="nothing">
            {searching ? "Kein Dokument passt zu dieser Suche." : "Hier ist noch kein Dokument."}
          </p>
        )}
        <OpenDocuments runs={of("offen")} total={total("offen")} />
        {done.length > 0 && (
          <section class="group group-done" id="fertig" aria-labelledby="h-fertig">
            <h2 id="h-fertig">
              Fertig <span>{total("fertig").toLocaleString("de-DE")}</span>
            </h2>
            <p class="quiet">{count(data.today, "Dokument", "Dokumente")} davon heute.</p>
            <RunList runs={done} wide={took} />
          </section>
        )}
        {more >= filter.limit && (
          <a class="btn" href={address(filter.limit + 50)}>
            Weitere 50 laden
          </a>
        )}
      </Live>
    </Layout>
  );
}
