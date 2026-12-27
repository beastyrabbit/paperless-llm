import type { Batch, Standing } from "../../pipeline/archive.js";
import { type Overview, type Run, type Shell, steps } from "../model.js";
import { count, dateText, explain, sinceText } from "../text.js";
import { Action, Icon, Live, Message, PaperlessLink, Sheet } from "./components.js";
import { Layout } from "./layout.js";

export interface OverviewProps {
  data: Overview;
  batch?: Batch;
  polling: boolean;
  /** Names of the services that do not answer. */
  down: string[];
  notice?: string;
}
export const titleOf = ({ doc }: Pick<Run, "doc">) => doc.title || `Nr. ${doc.id}`;
const label = (run: Run) => `Nr. ${run.doc.id}, ${titleOf(run)}`;
const documentUrl = ({ doc }: Run) => `/dokumente/${doc.id}`;

/** More sheets than this do not fit on one stop. */
const PILE = 5;
function Pile({ runs, total = runs.length }: { runs: Run[]; total?: number }) {
  const shown = runs.slice(0, PILE);
  return (
    <div class="pile">
      {shown.map((run) => (
        <a key={run.doc.id} href={documentUrl(run)} aria-label={label(run)}>
          <Sheet standing={run.doc.standing} />
        </a>
      ))}
      {total > shown.length && <span class="pile-more">+{total - shown.length}</span>}
    </div>
  );
}
function stopText(runs: Run[]): { text: string; look: string } {
  const at = (standing: Standing) => runs.filter(({ doc }) => doc.standing === standing);
  const [running] = at("laeuft");
  const read = at("liest").length;
  const stuck = at("fehler").length;
  const waiting = at("wartet").length;
  if (running) return { text: `1 läuft ${sinceText(running.since)}`, look: " stop-on" };
  if (read) return { text: `${read} ${read === 1 ? "wird" : "werden"} gelesen`, look: " stop-on" };
  if (stuck) return { text: `${stuck} ${stuck === 1 ? "hängt" : "hängen"}`, look: " stop-stuck" };
  if (waiting) return { text: `${waiting} ${waiting === 1 ? "wartet" : "warten"}`, look: "" };
  return { text: "frei", look: " stop-empty" };
}
function Zone({
  look,
  number,
  name,
  href,
  children,
}: {
  look: string;
  number: number;
  name: string;
  href: string;
  children?: string;
}) {
  return (
    <a class={`zone zone-${look}`} href={href}>
      <b>{number.toLocaleString("de-DE")}</b> <span>{name}</span>
      <small>{children}</small>
    </a>
  );
}
/** The whole workflow. Every sheet is a document, at the place where it is right now. */
function Line({ data, down }: { data: Overview; down: string[] }) {
  const { shell, moving, stuck, recent } = data;
  const { counts } = shell;
  const all = [...stuck, ...moving];
  const waiting = moving.filter(({ position }) => position === 0);
  const beyond = moving.filter(({ doc, position }) => doc.standing === "wartet" && position > 0);
  const active = moving.find(({ doc }) => doc.standing === "laeuft");
  const working = counts.laeuft + counts.liest;
  const reading = working ? "Mistral liest" : "gerade ist Ruhe";
  const reason = data.trouble && explain(data.trouble.reason).title;
  return (
    <section class="line" aria-label="Der Ablauf mit allen Dokumenten">
      <Zone
        look="wait"
        number={counts.wartet}
        name={counts.wartet === 1 ? "wartet" : "warten"}
        href="/ablauf#wartet"
      >
        {counts.wartet ? (reason ?? "sind gleich an der Reihe") : "nichts in der Schlange"}
      </Zone>
      <Zone
        look={working ? "work" : "idle"}
        number={working}
        name="in Arbeit"
        href="/ablauf#arbeit"
      >
        {active ? `Nr. ${active.doc.id} läuft gerade durch Schritt ${active.position}` : reading}
      </Zone>
      <Zone
        look={counts.fehler ? "stuck" : "calm"}
        number={counts.fehler}
        name={counts.fehler === 1 ? "hängt" : "hängen"}
        href="/ablauf#haengt"
      >
        {stuck[0] ? sinceText(stuck[0].since) : "alles läuft durch"}
      </Zone>
      <Zone look="done" number={counts.fertig} name="fertig" href="/ablauf#fertig">
        {`${data.today} davon heute`}
      </Zone>
      <div class="entrance">
        <Pile runs={waiting} total={Math.max(0, counts.wartet - beyond.length)} />
        <div class="track" aria-hidden="true">
          <span class="end end-open" />
        </div>
        <div class="under">
          <p class="name">Eingang</p>
          <p class="state">
            {counts.wartet ? `${counts.wartet} in der Schlange` : "nichts wartet"}
          </p>
          {counts.offen > 0 && (
            <p class="state">
              <a href="/ablauf?stand=offen">
                {counts.offen.toLocaleString("de-DE")} nicht gestartet
              </a>
            </p>
          )}
        </div>
      </div>
      <ol class="stops">
        {steps.map(({ key, name, service }, index) => {
          const runs = all.filter(({ position }) => position === index + 1);
          const { text, look } = stopText(runs);
          return (
            <li key={key} class={`stop${look}`}>
              <Pile
                runs={runs}
                total={index === 0 ? Math.max(runs.length, counts.liest) : undefined}
              />
              <div class="track" aria-hidden="true">
                <span class="number">{index + 1}</span>
              </div>
              <div class="under">
                <p class="name">
                  <span class="hidden">Schritt {index + 1}: </span>
                  {name}
                </p>
                <p class="state">{text}</p>
                <p class="service">{service}</p>
              </div>
            </li>
          );
        })}
      </ol>
      <div class="arrival">
        <Pile runs={recent.slice(0, 4)} />
        <div class="track" aria-hidden="true">
          <span class="end end-done">
            <Icon name="check" />
          </span>
        </div>
        <div class="under">
          <p class="name">In Paperless</p>
          <p class="state">
            {recent[0] ? `zuletzt ${dateText(recent[0].job?.updated_at)}` : "noch keins"}
          </p>
        </div>
      </div>
      <p class="services">
        {down.length ? (
          <>
            Antwortet gerade nicht: {down.join(", ")}.{" "}
            <a href="/einstellungen#dienste">Dienste ansehen</a>
          </>
        ) : (
          "Keine Störung bei den fünf Diensten bekannt."
        )}
      </p>
    </section>
  );
}
/** The switch between trying single documents and running without a person. */
function Automatic({ shell, heldBack }: { shell: Shell; heldBack: number }) {
  if (shell.automatic)
    return (
      <section class="switch switch-on" aria-labelledby="automatik">
        <div>
          <h2 id="automatik">Automatik ist an</h2>
          <p>Neue Dokumente laufen von selbst durch alle fünf Schritte.</p>
        </div>
        <Action to="/automatik" name="an" value="nein">
          Automatik ausschalten
        </Action>
      </section>
    );
  const held = count(heldBack, "neues Dokument wartet", "neue Dokumente warten");
  const starts = count(heldBack, "neues Dokument startet", "neue Dokumente starten");
  const question =
    "Automatik einschalten? Neue Dokumente gehen dann von selbst an Mistral, Gemini und GPT, und die Felder werden in Paperless geschrieben.";
  return (
    <section class="switch" aria-labelledby="automatik">
      <div>
        <h2 id="automatik">Automatik ist aus</h2>
        <p>
          Zum Ausprobieren: An Mistral und die Modelle geht nur, was du selbst startest.
          {heldBack > 0 && ` ${held} darauf.`}
        </p>
      </div>
      <Action
        to="/automatik"
        name="an"
        value="ja"
        strong
        confirm={heldBack ? `${question} ${starts} sofort.` : question}
      >
        Automatik einschalten
      </Action>
    </section>
  );
}
function Stuck({ stuck, shell }: { stuck: Run[]; shell: Shell }) {
  const [run] = stuck;
  if (!run) return null;
  const { title, text } = explain(run.reason ?? "");
  const stop = steps[run.position - 1]?.name ?? "";
  const others = shell.counts.fehler - 1;
  return (
    <Message
      title={`Nr. ${run.doc.id} hängt bei „${stop}“: ${title}`}
      actions={
        <>
          {run.job && (
            <Action to={`/laeufe/${run.job.id}/erneut`} strong>
              <Icon name="again" />
              Noch einmal versuchen
            </Action>
          )}
          <PaperlessLink url={shell.externalUrl} id={run.doc.id} />
        </>
      }
    >
      {text} <a href={documentUrl(run)}>{titleOf(run)} ansehen</a>
      {others > 0 && (
        <>
          {" "}
          oder <a href="/ablauf#haengt">{count(others, "weiteres", "weitere")}</a>
        </>
      )}
    </Message>
  );
}
function OldDocuments({ shell, batch }: { shell: Shell; batch?: Batch }) {
  const open = shell.counts.offen;
  const started = shell.total - open;
  const share = shell.total ? Math.round((started / shell.total) * 100) : 0;
  return (
    <div id="offene">
      <p class="old-number">
        <b>{open.toLocaleString("de-DE")}</b> {open === 1 ? "Dokument ist" : "Dokumente sind"} noch
        nicht gestartet
      </p>
      <div class="bar" role="img" aria-label={`${started} von ${shell.total} gestartet`}>
        <i style={`width:${share}%`} />
      </div>
      {batch && batch.open > 0 ? (
        <>
          <p class="quiet">
            Gerade läuft ein Stapel: {batch.finished} von {batch.size} fertig.
          </p>
          <Action to="/offene/anhalten">Anhalten</Action>
        </>
      ) : (
        open > 0 && (
          <>
            <p class="quiet">
              Neueste zuerst. Mistral liest, was es noch nicht kennt, und berechnet jede Seite.
            </p>
            <div class="row">
              <Action to="/offene/starten" name="anzahl" value={Math.min(open, 10)} strong>
                Nächste {Math.min(open, 10)} starten
              </Action>
              {open > 10 && (
                <Action
                  to="/offene/starten"
                  name="anzahl"
                  value={open}
                  confirm={`Wirklich alle ${open} Dokumente starten? Mistral liest, was es noch nicht kennt, und berechnet jede Seite. Vorhandene falsche Werte werden korrigiert.`}
                >
                  Alle {open} starten
                </Action>
              )}
            </div>
          </>
        )
      )}
    </div>
  );
}
export function RunList({ runs, wide }: { runs: Run[]; wide?: (run: Run) => string }) {
  return (
    <ol class={wide ? "list list-wide" : "list"}>
      {runs.map((run) => (
        <li key={run.doc.id}>
          <a href={documentUrl(run)}>
            <span class="time">{dateText(run.job?.updated_at)}</span>
            <span class="who">
              <b>
                {wide && <span class="nr">Nr. {run.doc.id}</span>} {titleOf(run)}
              </b>
              <span>
                {run.job?.last_error
                  ? "kein Text zu lesen"
                  : `${run.doc.document_type ?? "ohne Typ"}, ${run.doc.correspondent ?? "ohne Absender"}`}
              </span>
            </span>
            {wide && <span class="time took">{wide(run)}</span>}
            <Icon name="forward" />
          </a>
        </li>
      ))}
    </ol>
  );
}
export function OverviewPage({ data, batch, polling, down, notice }: OverviewProps) {
  const { shell, recent } = data;
  const busy = shell.counts.laeuft + shell.counts.liest + shell.counts.wartet > 0;
  return (
    <Layout title="Übersicht" active="uebersicht" shell={shell} notice={notice}>
      <h1 class="hidden">Übersicht</h1>
      <Live from="/" every={busy ? 5 : 30} also="#offene,#zuletzt">
        {!polling && (
          <Message title="Der Dienst ist ausgeschaltet">
            Er bearbeitet nichts, bis <code>polling.enabled</code> in der Konfiguration
            eingeschaltet ist.
          </Message>
        )}
        <Line data={data} down={down} />
        <Automatic shell={shell} heldBack={data.heldBack} />
        <Stuck stuck={data.stuck} shell={shell} />
      </Live>
      <div class="columns">
        <section aria-labelledby="starten">
          <h2 id="starten">Starten</h2>
          <form class="single" method="post" action="/dokumente/bearbeiten">
            <div class="row">
              <label>
                <span>Ein bestimmtes Dokument</span>
                <input
                  id="nummer"
                  name="nummer"
                  required
                  autocomplete="off"
                  placeholder="Nummer oder Adresse aus Paperless"
                />
              </label>
              <button class="btn btn-strong" type="submit">
                Starten
              </button>
            </div>
          </form>
          <OldDocuments shell={shell} batch={batch} />
        </section>
        <section aria-labelledby="h-zuletzt">
          <h2 id="h-zuletzt">Zuletzt fertig</h2>
          <div id="zuletzt">
            {recent.length ? (
              <>
                <RunList runs={recent} />
                <a class="more" href="/ablauf#fertig">
                  Alle {shell.counts.fertig.toLocaleString("de-DE")} im Ablauf
                  <Icon name="forward" />
                </a>
              </>
            ) : (
              <p class="quiet">Noch ist kein Dokument fertig.</p>
            )}
          </div>
        </section>
      </div>
    </Layout>
  );
}
