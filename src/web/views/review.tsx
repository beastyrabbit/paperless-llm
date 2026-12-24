import type { Change, Proposal } from "../../db/store.js";
import type { Entity } from "../../paperless/client.js";
import { fieldValue } from "../../pipeline/apply.js";
import { groundedRange } from "../../pipeline/gate.js";
import { parseJson } from "../../util.js";
import { entityList, kindOf, proposalName, type ReviewData, shownValue } from "../model.js";
import { checkLines, count, dateText, fieldName, valueText, whyHeld } from "../text.js";
import { Empty, Excerpt, Facts, Ledger, Part } from "./components.js";
import { Written } from "./history.js";
import { Layout } from "./layout.js";

const link = (data: ReviewData, id: number) => `${data.shell.externalUrl}/documents/${id}/details`;
const titleOf = (data: ReviewData, id: number) =>
  data.documents.get(id)?.title || data.titles.get(id) || `Nr. ${id}`;
const Original = ({ data, id }: { data: ReviewData; id: number }) => (
  <a href={link(data, id)}>Im Original ansehen</a>
);
const kindName = (kind: string) => (kind === "correspondent" ? "Absender" : "Dokumenttyp");

function EntitySelect({
  name,
  label,
  entities,
  selected,
}: {
  name: string;
  label: string;
  entities: Entity[];
  selected?: unknown;
}) {
  const sorted = [...entities].sort((a, b) => a.name.localeCompare(b.name, "de"));
  return (
    <select name={name} aria-label={label}>
      <option value="">bitte wählen</option>
      {sorted.map((entity) => (
        <option key={entity.id} value={entity.id} selected={entity.id === selected}>
          {entity.name}
        </option>
      ))}
    </select>
  );
}
function NameChoice({
  value,
  title,
  note,
  facts,
}: {
  value: string | number;
  title: string;
  note?: string;
  facts?: string;
}) {
  return (
    <label class="choice">
      <input type="radio" name="wahl" value={value} required />
      <span>
        {title}
        {note && <span class="choice-sub">{note}</span>}
      </span>
      <span class="choice-facts">{facts}</span>
    </label>
  );
}
function NewName({ proposal, data }: { proposal: Proposal; data: ReviewData }) {
  const waiting = data.waiting.get(proposal.id) ?? [];
  const ids = waiting.map(({ doc_id }) => Number(doc_id));
  const [example] = waiting;
  const name = proposalName(proposal);
  const kind = kindName(proposal.entity_kind);
  const similar = data.nearest.get(proposal.id) ?? [];
  const evidence = parseJson<{ quote?: string }>(proposal.evidence_json, {});
  return (
    <li class="proposal proposal-two" id={`name-${proposal.id}`}>
      <div class="proposal-what">
        <p class="label">Neuer {kind}</p>
        <h3 class="proposal-name">{name}</h3>
        <p class="field-why">
          Zwei Prüfungen haben in Paperless keinen passenden Eintrag gefunden.
          {similar.length > 0 && " Ähnliche stehen zur Wahl."}
        </p>
        <p class="applies">
          Betrifft {count(ids.length, "Dokument", "Dokumente")}:{" "}
          {ids.slice(0, 5).map((id, index) => (
            <span key={id}>
              {index > 0 && ", "}
              <a href={link(data, id)}>{titleOf(data, id)}</a>
            </span>
          ))}
          {ids.length > 5 && " und weitere"}
        </p>
        <form class="proposal-form" method="post" action={`/pruefen/namen/${proposal.id}`}>
          <fieldset disabled={data.shell.unavailable}>
            <legend class="label">Was soll gelten?</legend>
            <div class="choices choices-ruled">
              <NameChoice value="neu" title="Neu anlegen" note={`als „${name}“`} />
              {similar.map((entity) => (
                <NameChoice
                  key={entity.id}
                  value={entity.id}
                  title={entity.name}
                  note="gibt es schon"
                  facts={
                    entity.document_count === undefined
                      ? undefined
                      : count(entity.document_count, "Dokument", "Dokumente")
                  }
                />
              ))}
              <NameChoice value="anderer" title="Ein anderer vorhandener Eintrag" />
              <NameChoice
                value="leer"
                title={`Kein ${kind}`}
                note={
                  ids.length > 1
                    ? `das Feld bleibt in allen ${ids.length} Dokumenten leer`
                    : "das Feld bleibt leer"
                }
              />
            </div>
          </fieldset>
          <div class="filter">
            <EntitySelect
              name="eintrag"
              label={`Anderer vorhandener ${kind}`}
              entities={entityList(data.catalog, proposal.entity_kind)}
            />
          </div>
          <div class="actions">
            <button class="btn btn-primary" type="submit" disabled={data.shell.unavailable}>
              Entscheidung speichern
            </button>
          </div>
        </form>
      </div>
      {example && (
        <Excerpt
          text={data.documents.get(Number(example.doc_id))?.content}
          quote={evidence.quote ?? null}
          caption={<Original data={data} id={Number(example.doc_id)} />}
        />
      )}
    </li>
  );
}
const decisions = [
  ["uebernehmen", "yes", "Übernehmen"],
  ["offen", "open", "Offen lassen"],
  ["verwerfen", "no", "Verwerfen"],
] as const;
function CurrentValue({ change, data }: { change: Change; data: ReviewData }) {
  const doc = data.documents.get(Number(change.doc_id));
  if (!doc) return <small>Der Wert in Paperless ist gerade nicht abrufbar</small>;
  const value = fieldValue(doc, change.field_name, parseJson(change.check_results_json, {}));
  if (value === null || value === "") return <small>In Paperless steht noch nichts</small>;
  const entity = entityList(data.catalog, change.field_name).find(({ id }) => id === value);
  const text = valueText(value, change.field_name, kindOf(data.catalog, change));
  return <small>In Paperless steht {entity?.name ?? text}</small>;
}
function Field({ change, data }: { change: Change; data: ReviewData }) {
  const { id, field_name } = change;
  const value = shownValue(change);
  const entities = entityList(data.catalog, field_name);
  const checks = checkLines(change);
  const usable =
    parseJson<{ typeValid?: boolean }>(change.check_results_json, {}).typeValid !== false;
  return (
    <div class="field">
      <div class="field-decide">
        <h4 class="pick">{fieldName(field_name)}</h4>
        <p class="field-value">
          {value === null
            ? "nicht erkannt"
            : valueText(value, field_name, kindOf(data.catalog, change))}
          <CurrentValue change={change} data={data} />
        </p>
        <p class="field-why">{whyHeld(change)}</p>
        {entities.length > 0 && (
          <div class="filter">
            <EntitySelect
              name={`eintrag-${id}`}
              label={`${fieldName(field_name)} wählen`}
              entities={entities}
              selected={parseJson<unknown>(change.proposed_value_json, null)}
            />
          </div>
        )}
        <fieldset disabled={data.shell.unavailable}>
          <legend class="vh">Entscheidung zu {fieldName(field_name)}</legend>
          <div class="seg seg-decide">
            {decisions.map(([choice, style, text]) => (
              <label key={choice}>
                <input
                  class={style}
                  type="radio"
                  name={`wahl-${id}`}
                  value={choice}
                  checked={choice === "offen"}
                  disabled={choice === "uebernehmen" && !usable}
                />
                <span>{text}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {checks.length > 0 && (
          <details class="checks">
            <summary>Was geprüft wurde</summary>
            <ul class="gates">
              {checks.map(({ passed, title, detail }) => (
                <li key={title} class={`gate gate-${passed ? "pass" : "fail"}`}>
                  <div>
                    <b>{title}</b>
                    <span>{detail ?? (passed ? "ja" : "nein")}</span>
                  </div>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <Excerpt
        text={data.documents.get(Number(change.doc_id))?.content}
        quote={change.evidence_quote}
        caption={<Original data={data} id={Number(change.doc_id)} />}
      />
    </div>
  );
}
function Slip({ id, changes, data }: { id: number; changes: Change[]; data: ReviewData }) {
  const doc = data.documents.get(id);
  const written = data.written.get(id) ?? [];
  const nameOf = (kind: "document_type" | "correspondent") =>
    entityList(data.catalog, kind).find((entity) => entity.id === doc?.[kind])?.name ?? "offen";
  return (
    <article class="slip" id={`doc-${id}`} aria-labelledby={`t-${id}`}>
      <div class="slip-margin">
        <p class="docno">Nr. {id}</p>
        {doc && (
          <Facts
            className="facts"
            of={[
              ["Dokumenttyp", nameOf("document_type")],
              ["Absender", nameOf("correspondent")],
              ["Eingang", dateText(doc.added, false)],
            ]}
          />
        )}
      </div>
      <div class="slip-body">
        <header>
          <h3 class="slip-title" id={`t-${id}`}>
            <a href={link(data, id)}>{titleOf(data, id)}</a>
          </h3>
          <p class="slip-sub">
            {count(changes.length, "Feld wartet", "Felder warten")} auf dich
            {written.length > 0 && `, ${count(written.length, "ist", "sind")} schon geschrieben`}.
          </p>
        </header>
        <form class="slip-form" method="post" action={`/pruefen/dokumente/${id}`}>
          <div class="staged">
            {changes.map((change) => (
              <Field key={change.id} change={change} data={data} />
            ))}
          </div>
          {written.length > 0 && (
            <details class="applied">
              <summary>Schon geschriebene Felder zeigen</summary>
              <Written changes={written} />
            </details>
          )}
          <div class="actions">
            <button class="btn btn-primary" type="submit" disabled={data.shell.unavailable}>
              Entscheidungen speichern
            </button>
            <a class="btn" href={link(data, id)}>
              In Paperless korrigieren
            </a>
            <p class="actions-note">Was du in Paperless selbst einträgst, gilt.</p>
          </div>
        </form>
      </div>
    </article>
  );
}
function LinkQuestion({ change, data }: { change: Change; data: ReviewData }) {
  const id = Number(change.doc_id);
  const checks = parseJson<{ linkTarget?: number; identifier?: string }>(
    change.check_results_json,
    {},
  );
  const target = Number(checks.linkTarget);
  const number = checks.identifier ?? "";
  const targetText = data.documents.get(target)?.content;
  return (
    <article class="slip" id={`link-${change.id}`}>
      <div class="slip-margin">
        <p class="docno">
          Nr. {id} und {target}
        </p>
      </div>
      <div class="slip-body">
        <header>
          <h3 class="slip-title">Gehören diese beiden Dokumente zusammen?</h3>
          <p class="slip-sub">
            <a href={link(data, id)}>{titleOf(data, id)}</a> und{" "}
            <a href={link(data, target)}>{titleOf(data, target)}</a> nennen dieselbe Nummer
            {number && ` ${number}`}, haben aber nicht denselben bekannten Absender.
          </p>
        </header>
        <Excerpt
          text={data.documents.get(id)?.content}
          quote={change.evidence_quote}
          caption={<Original data={data} id={id} />}
        />
        {targetText && groundedRange(targetText, number) && (
          <Excerpt
            text={targetText}
            quote={number}
            caption={<Original data={data} id={target} />}
          />
        )}
        <form class="actions" method="post" action={`/pruefen/verknuepfungen/${change.id}`}>
          <button
            class="btn btn-primary"
            type="submit"
            name="wahl"
            value="ja"
            disabled={data.shell.unavailable}
          >
            Verknüpfen
          </button>
          <button
            class="btn btn-danger"
            type="submit"
            name="wahl"
            value="nein"
            disabled={data.shell.unavailable}
          >
            Nicht verknüpfen
          </button>
          <p class="actions-note">Ein abgelehntes Paar wird nicht wieder vorgeschlagen.</p>
        </form>
      </div>
    </article>
  );
}
const LINKS_SHOWN = 5;
const restHeadings = ["Dokument", "Offen"];
export function ReviewPage({ data, notice }: { data: ReviewData; notice?: string }) {
  const { work, shell, shown } = data;
  const rest = [...work.documents].filter(([id]) => !shown.includes(id));
  return (
    <Layout
      title="Prüfen"
      active="pruefen"
      shell={shell}
      notice={notice}
      lede={
        shell.decisions
          ? `${count(shell.decisions, "Entscheidung", "Entscheidungen")}. Was du offen lässt, bleibt hier liegen.`
          : "Hier landet nur, was der Dienst nicht sicher weiß."
      }
      summary={
        <Facts
          className="infoblock"
          of={[
            ["Neue Namen", work.proposals.length],
            ["Dokumente mit offenen Feldern", work.documents.size],
            ["Verknüpfungen", work.links.length],
            ["Älteste Frage", work.oldest ? dateText(work.oldest, false) : "keine"],
          ]}
        />
      }
    >
      {!shell.decisions && (
        <Part id="leer" title="Nichts zu prüfen">
          <Empty title="Alles entschieden.">
            Neue Fragen erscheinen hier von selbst. <a href="/">Zur Übersicht</a>
          </Empty>
        </Part>
      )}
      {work.proposals.length > 0 && (
        <Part
          id="names"
          title="Neue Namen"
          note="Einmal entschieden gilt ein Name für jedes Dokument, das ihn braucht."
        >
          <ul id="names">
            {work.proposals.map((proposal) => (
              <NewName key={proposal.id} proposal={proposal} data={data} />
            ))}
          </ul>
        </Part>
      )}
      {work.documents.size > 0 && (
        <Part id="docs" title="Felder" lead>
          <p>
            Was sicher war, steht schon in Paperless. Hier steht, was unsicher blieb. Verworfenes
            kommt nur wieder, wenn du das Dokument neu verarbeiten lässt.
          </p>
        </Part>
      )}
      {shown.map((id) => (
        <Slip key={id} id={id} changes={work.documents.get(id) ?? []} data={data} />
      ))}
      {rest.length > 0 && (
        <Part
          id="rest"
          title={count(rest.length, "weiteres Dokument", "weitere Dokumente")}
          note="Rücken nach, sobald du oben gespeichert hast."
        >
          <Ledger headings={restHeadings}>
            {rest.map(([id, changes]) => (
              <tr key={id}>
                <td class="cell-main">
                  <a href={link(data, id)}>{titleOf(data, id)}</a>
                </td>
                <td data-label="Offen">
                  {changes.map(({ field_name }) => fieldName(field_name)).join(", ")}
                </td>
              </tr>
            ))}
          </Ledger>
        </Part>
      )}
      {work.links.length > 0 && (
        <Part id="links" title="Verknüpfungen" lead>
          <p>
            Sichere Paare sind schon verknüpft.
            {work.links.length > LINKS_SHOWN &&
              ` Hier stehen ${LINKS_SHOWN} von ${work.links.length}, der Rest rückt nach.`}
          </p>
        </Part>
      )}
      {work.links.slice(0, LINKS_SHOWN).map((change) => (
        <LinkQuestion key={change.id} change={change} data={data} />
      ))}
    </Layout>
  );
}
