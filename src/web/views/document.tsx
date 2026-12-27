import type { Change } from "../../db/store.js";
import type { Candidate } from "../../pipeline/context.js";
import { durationOf, type Run, type Shell, type StepKey, steps, type Written } from "../model.js";
import {
  count,
  dateText,
  durationText,
  fieldName,
  newText,
  percent,
  previousText,
  quoteText,
  sinceText,
  valueText,
  wasCreated,
} from "../text.js";
import { Action, Icon, Live, Message, PaperlessLink, Sheet, Value, Values } from "./components.js";
import { situation } from "./flow.js";
import { Layout } from "./layout.js";
import { titleOf } from "./overview.js";

export interface DocumentData {
  shell: Shell;
  run: Run;
  written: Written;
}
type State = "done" | "now" | "stuck" | "next";
/** Where a step stands for this document. */
function stateOf({ doc, position }: Run, number: number): State {
  if (number < position) return "done";
  if (number > position) return "next";
  if (doc.standing === "fehler") return "stuck";
  return doc.standing === "wartet" ? "next" : "now";
}
const changeOf = (written: Written, field: string) =>
  written.now.find((change) => change.field_name === field);

function Before({ change }: { change?: Change }) {
  const previous = change && previousText(change);
  return previous ? (
    <p class="before">
      Vorher: <s>{previous}</s>
    </p>
  ) : null;
}
const Quote = ({ text }: { text?: string | null }) =>
  quoteText(text) ? <q>{quoteText(text)}</q> : null;
function Tag({ change }: { change?: Change }) {
  if (!change) return null;
  if (wasCreated(change)) return <span class="tag tag-new">neu angelegt</span>;
  return previousText(change) ? <span class="tag">ersetzt</span> : null;
}

function TextResult({ run }: { run: Run }) {
  const { text } = run.progress;
  if (!text) return <p>Der Text ist da.</p>;
  const size = `${text.characters.toLocaleString("de-DE")} Zeichen`;
  return (
    <Values>
      <Value name="Umfang">
        <b>{text.pages ? `${count(text.pages, "Seite", "Seiten")}, ${size}` : size}</b>
      </Value>
      <Value name="Anfang">
        <div class="excerpt">{text.start}</div>
      </Value>
    </Values>
  );
}
function Certain({ candidate }: { candidate: Candidate }) {
  const sure = candidate.confidence ?? 0;
  return (
    <>
      <span class="certain" aria-hidden="true">
        <i style={`width:${Math.round(sure * 100)}%`} />
      </span>
      <span class="quiet">{percent(sure)} sicher</span>
    </>
  );
}
function ChoiceResult({ run }: { run: Run }) {
  const { decisions, typed } = run.progress;
  const chosen = [...(decisions?.fields ?? []), ...(typed?.choices ?? [])];
  const tags = chosen.filter(({ field }) => field.startsWith("tag:"));
  const others = chosen.filter(({ field }) => !field.startsWith("tag:"));
  const guess = decisions?.type;
  return (
    <Values>
      <Value name="Tags">
        {tags.length ? (
          <ul class="tags">
            {tags.map((tag) => (
              <li key={tag.field}>
                <b>{tag.field.slice(4)}</b>
                <Certain candidate={tag} />
              </li>
            ))}
          </ul>
        ) : (
          <b class="none">keine neuen</b>
        )}
      </Value>
      {others.map((choice) => (
        <Value key={choice.field} name={fieldName(choice.field)}>
          <b>{String(choice.checks?.displayValue ?? valueText(choice.value, choice.field))}</b>
          <p class="how">{percent(choice.confidence ?? 0)} sicher</p>
        </Value>
      ))}
      <Value name="Vermuteter Typ">
        <b class={guess?.name ? undefined : "none"}>{guess?.name ?? "keiner passt"}</b>
        {guess?.name && <p class="how">{percent(guess.confidence ?? 0)} sicher</p>}
      </Value>
    </Values>
  );
}
/** How the type was found, in one sentence. */
function typeReason({ progress }: Run, change?: Change) {
  const { type, decisions } = progress;
  if (!change)
    return type
      ? "Stand schon in Paperless oder wurde von dir geändert."
      : "Nichts geändert. Was in Paperless steht, passt, oder kein Typ war sicher genug.";
  if (wasCreated(change))
    return "Kein vorhandener Typ passte. Das Prüfmodell hat ihn deshalb neu angelegt.";
  if (type?.by === "check") return "Das Prüfmodell hat entschieden.";
  return `Das Auswahlmodell war sich zu ${percent(decisions?.type?.confidence ?? 0)} sicher.`;
}
function senderReason({ progress }: Run, change?: Change) {
  const { sender, senderSearch } = progress;
  if (!change)
    return sender
      ? "Stand schon in Paperless oder wurde von dir geändert."
      : "Nichts geändert. Was in Paperless steht, passt, oder das Dokument nennt keinen Absender.";
  if (wasCreated(change))
    return "In der Liste gab es ihn nicht. Das Prüfmodell hat noch einmal gesucht und ihn neu angelegt.";
  if (sender?.by !== "check") return "Das Lesemodell hat ihn in der Liste der Absender gefunden.";
  return senderSearch?.decision === "existing" &&
    sender &&
    "id" in sender &&
    senderSearch.id === sender.id
    ? "Das Lesemodell hat ihn gefunden, das Prüfmodell hat es bestätigt."
    : "Das Prüfmodell hat selbst gesucht und entschieden.";
}
function EntityResult({ run, written }: { run: Run; written: Written }) {
  const { doc, progress } = run;
  const type = changeOf(written, "document_type");
  const sender = changeOf(written, "correspondent");
  const entry = (
    name: string,
    change: Change | undefined,
    current: string | null,
    none: string,
  ) => (
    <>
      <b class={change || current ? undefined : "none"}>
        {change ? newText(change) : (current ?? none)}
      </b>{" "}
      <Tag change={change} />
      <Quote
        text={change?.evidence_quote ?? (name === "Absender" ? progress.sender?.quote : null)}
      />
      <Before change={change} />
    </>
  );
  return (
    <Values>
      <Value name="Typ">
        {entry("Typ", type, doc.document_type, "kein Typ")}
        <p class="how">{typeReason(run, type)}</p>
      </Value>
      <Value name="Absender">
        {entry("Absender", sender, doc.correspondent, "kein Absender")}
        <p class="how">{senderReason(run, sender)}</p>
      </Value>
    </Values>
  );
}
function FieldsResult({ run, written }: { run: Run; written: Written }) {
  const { typed } = run.progress;
  const { extraction, checked = [], corrected = [], doubted = [] } = typed ?? {};
  if (!extraction) return <p>Keine Felder gelesen.</p>;
  const ended = run.position > 5;
  const title = changeOf(written, "title");
  return (
    <Values>
      <Value name="Titel">
        <b class={extraction.title ? undefined : "none"}>{extraction.title ?? "kein Titel"}</b>
        <Before change={title} />
      </Value>
      {extraction.readings.map(({ field, value, quote }) => {
        const again = corrected.find((entry) => entry.field === field.field);
        const first = checked.find((entry) => entry.field === field.field);
        const change = changeOf(written, field.field);
        const reviewed = doubted.includes(field.field);
        const final = reviewed ? again : first;
        const text = (of: unknown) => valueText(of, field.field, field.kind);
        const differs = reviewed && final && text(first?.value) !== text(final.value);
        const missing = value === null || value === "";
        return (
          <Value key={field.field} name={fieldName(field.field)}>
            {missing ? (
              <>
                <b class="none">kein Wert</b>
                <p class="how">Steht nicht im Dokument.</p>
              </>
            ) : (
              <>
                <b>{change ? newText(change) : text(final?.value ?? value)}</b>
                <Quote text={final?.evidenceQuote ?? quote} />
                <Before change={change} />
                {differs && (
                  <p class="how">
                    Das Prüfmodell hat korrigiert. Gelesen wurde zuerst {text(first?.value)}.
                  </p>
                )}
                {reviewed && final?.passed && !differs && (
                  <p class="how">Vom Prüfmodell bestätigt.</p>
                )}
                {!final?.passed && (
                  <p class="how">Nicht sicher genug. In Paperless bleibt, was dort steht.</p>
                )}
                {ended && final?.passed && !change && (
                  <p class="how">Stand schon in Paperless oder wurde von dir geändert.</p>
                )}
              </>
            )}
          </Value>
        );
      })}
    </Values>
  );
}
function WriteResult({ written }: { written: Written }) {
  const { now } = written;
  if (!now.length)
    return <p class="fact">Nichts zu schreiben. In Paperless stand schon alles richtig.</p>;
  return (
    <>
      <p class="fact fact-ok">
        <Icon name="check" />
        {count(now.length, "Wert", "Werte")} geschrieben und zurückgelesen. Alles stimmt.
      </p>
      <Changes changes={now} />
    </>
  );
}
function Changes({ changes }: { changes: Change[] }) {
  const tags = changes.filter(({ field_name }) => field_name.startsWith("tag:"));
  const rest = changes.filter((change) => !tags.includes(change));
  return (
    <Values>
      {rest.map((change) => (
        <Value key={change.id} name={fieldName(change.field_name)}>
          <b>{newText(change)}</b> <Tag change={change} />
          <Before change={change} />
        </Value>
      ))}
      {tags.length > 0 && (
        <Value name="Tags">
          <b>{tags.map(({ field_name }) => field_name.slice(4)).join(", ")}</b>
        </Value>
      )}
    </Values>
  );
}
function Reading({ step }: { step: StepKey }) {
  const expected: Record<StepKey, string[]> = {
    text: ["Text"],
    choice: ["Tags", "Vermuteter Typ"],
    entities: ["Typ", "Absender"],
    fields: ["Titel", "Datum", "Weitere Felder"],
    write: ["Werte"],
  };
  return (
    <Values>
      {expected[step].map((name, index) => (
        <Value key={name} name={name}>
          <span class="shimmer" style={`width:${[52, 30, 41][index]}%`} />
        </Value>
      ))}
    </Values>
  );
}
function Result({ step, run, written }: { step: StepKey; run: Run; written: Written }) {
  switch (step) {
    case "text":
      return <TextResult run={run} />;
    case "choice":
      return <ChoiceResult run={run} />;
    case "entities":
      return <EntityResult run={run} written={written} />;
    case "fields":
      return <FieldsResult run={run} written={written} />;
    default:
      return <WriteResult written={written} />;
  }
}
/** When a step ran and for how long. */
function timing({ times }: Run, step: StepKey, state: State) {
  const { start, end } = times[step] ?? {};
  if (state === "now") return sinceText(start) || "läuft";
  if (state === "stuck") return "hängt";
  if (state === "next") return "kommt danach";
  if (!end) return step === "text" ? "lag schon vor" : "fertig";
  return start
    ? `${dateText(end)}, ${durationText(Date.parse(end) - Date.parse(start))}`
    : dateText(end);
}
function Steps({ run, written }: { run: Run; written: Written }) {
  const { title, text } = { title: situation(run).now, text: situation(run).more };
  return (
    <div class="steps">
      {steps.map(({ key, name, service, task }, index) => {
        const state = stateOf(run, index + 1);
        return (
          <section key={key} class={`step step-${state}`} id={key} aria-labelledby={`h-${key}`}>
            <header>
              <span class="number" aria-hidden="true">
                {index + 1}
              </span>
              <h2 id={`h-${key}`}>{name}</h2>
              <p class="meta">
                {service}, {timing(run, key, state)}
              </p>
            </header>
            {state === "done" && <Result step={key} run={run} written={written} />}
            {state === "now" && (
              <>
                <p class="fact">{task} Was es findet, steht hier, sobald der Schritt fertig ist.</p>
                <Reading step={key} />
              </>
            )}
            {state === "stuck" && (
              <p class="fact">
                {title}. {text}
              </p>
            )}
            {state === "next" && <p class="fact">{task}</p>}
          </section>
        );
      })}
    </div>
  );
}
function Way({ run }: { run: Run }) {
  return (
    <ol class="route" aria-label="Der Weg durch die fünf Schritte">
      {steps.map(({ key, name }, index) => {
        const state = stateOf(run, index + 1);
        return (
          <li key={key} class={`route-${state}`}>
            <a href={`#${key}`}>
              <span class="track" aria-hidden="true">
                <span class="number">{index + 1}</span>
                {(state === "now" || state === "stuck") && <Sheet standing={run.doc.standing} />}
              </span>
              <span class="name">
                <span class="hidden">Schritt {index + 1}: </span>
                {name}
              </span>
              <span class="time">{timing(run, key, state)}</span>
            </a>
          </li>
        );
      })}
    </ol>
  );
}
function summary(run: Run, { now }: Written) {
  if (run.job?.last_error)
    return "Mistral hat keinen Text gefunden. Deshalb ist kein Feld gefüllt.";
  const created = now.filter(wasCreated).map(({ field_name }) => fieldName(field_name));
  const replaced = now.filter((change) => !wasCreated(change) && previousText(change));
  const parts = [`${count(now.length, "Wert", "Werte")} geschrieben.`];
  if (created.length) parts.push(`Neu angelegt: ${created.join(" und ")}.`);
  if (replaced.length) parts.push(`${count(replaced.length, "Wert", "Werte")} ersetzt.`);
  const ms = durationOf(run);
  if (ms !== undefined) parts.push(`Dauer nach dem Lesen: ${durationText(ms)}.`);
  return parts.join(" ");
}
function Head({ run, written, shell }: DocumentData) {
  const { doc, job, ocr } = run;
  const { standing } = doc;
  const moving = ["laeuft", "liest", "wartet"].includes(standing);
  const { now, more } = situation(run);
  const retry = (ocr?.state === "retry_wait" ? ocr : job)?.id;
  const state =
    standing === "fertig"
      ? `Fertig, ${dateText(job?.updated_at)}`
      : standing === "offen"
        ? "Noch nicht gestartet"
        : now;
  return (
    <div class="doc-head">
      <div>
        <p class={`doc-state doc-${standing}`}>{state}</p>
        <h1>{titleOf(run)}</h1>
        <p class="quiet">
          Nr. {doc.id}, in Paperless seit {dateText(doc.added, false)}
        </p>
        <p class="doc-sum">
          {standing === "fertig" && summary(run, written)}
          {standing === "offen" && "Starte es, dann läuft es durch alle fünf Schritte."}
          {moving && more}
        </p>
      </div>
      <div class="row">
        <PaperlessLink url={shell.externalUrl} id={doc.id} />
        {standing === "offen" && (
          <Action to={`/dokumente/${doc.id}/bearbeiten`} strong>
            Starten
          </Action>
        )}
        {standing === "fertig" && (
          <Action to={`/dokumente/${doc.id}/bearbeiten`}>
            <Icon name="again" />
            Noch einmal durchlaufen lassen
          </Action>
        )}
        {(standing === "fehler" || (standing === "wartet" && run.reason)) && retry && (
          <Action to={`/laeufe/${retry}/erneut`} strong>
            <Icon name="again" />
            Jetzt versuchen
          </Action>
        )}
      </div>
    </div>
  );
}
export function DocumentPage({ data, notice }: { data: DocumentData; notice?: string }) {
  const { shell, run, written } = data;
  const { doc } = run;
  const moving = ["laeuft", "liest", "wartet"].includes(doc.standing);
  const noText = doc.standing === "fertig" && Boolean(run.job?.last_error);
  return (
    <Layout title={titleOf(run)} active="ablauf" shell={shell} notice={notice}>
      <a class="back" href="/ablauf">
        <Icon name="back" />
        Ablauf
      </a>
      <Live from={`/dokumente/${doc.id}`} every={moving ? 4 : undefined}>
        <Head {...data} />
        {doc.standing !== "offen" && !noText && (
          <>
            <Way run={run} />
            <Steps run={run} written={written} />
          </>
        )}
        {written.before.length > 0 && (
          <section class="earlier" aria-labelledby="h-frueher">
            <h2 id="h-frueher">Aus früheren Durchläufen</h2>
            <Changes changes={written.before} />
          </section>
        )}
        {doc.standing === "fertig" && !noText && (
          <Message kind="note" title="Etwas stimmt nicht?">
            Ändere es direkt in Paperless. Der Dienst lässt deinen Wert dann stehen.
          </Message>
        )}
      </Live>
    </Layout>
  );
}
