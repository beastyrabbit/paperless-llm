import type { Child } from "hono/jsx";
import { groundedRange } from "../../pipeline/gate.js";

export function Part({
  id,
  title,
  note,
  wide,
  lead,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  wide?: boolean;
  lead?: boolean;
  children?: Child;
}) {
  const classes = ["part", wide && "part-wide", lead && "part-lead"].filter(Boolean).join(" ");
  return (
    <section class={classes} aria-labelledby={`h-${id}`}>
      <div class="part-margin">
        <h2 id={`h-${id}`}>{title}</h2>
        {note && <p>{note}</p>}
      </div>
      {children}
    </section>
  );
}
const CONTEXT_LINES = 2;
/** The quoted passage with whole lines around it. The text is always escaped, never HTML. */
export function Excerpt({
  text,
  quote,
  caption,
}: {
  text?: string;
  quote: string | null;
  caption?: Child;
}) {
  if (!quote) return null;
  const range = text ? groundedRange(text, quote) : null;
  if (!text || !range)
    return (
      <figure class="excerpt">
        <blockquote lang="de">{quote}</blockquote>
        <figcaption>
          {text
            ? "So nennt das Modell die Stelle. Im Dokument steht sie nicht so."
            : "Der Text des Dokuments ist gerade nicht erreichbar."}
        </figcaption>
      </figure>
    );
  const before = text.slice(0, range.start).split("\n");
  const after = text.slice(range.end).split("\n");
  const start = before.slice(-1 - CONTEXT_LINES).join("\n");
  return (
    <figure class="excerpt">
      <blockquote lang="de">
        {start}
        <mark>{text.slice(range.start, range.end)}</mark>
        {after.slice(0, 1 + CONTEXT_LINES).join("\n")}
      </blockquote>
      <figcaption>
        Zeile {before.length}. {caption}
      </figcaption>
    </figure>
  );
}
export function Mark({ kind, children }: { kind: "ok" | "fail" | "none"; children: Child }) {
  return (
    <>
      <span class={`mark mark-${kind}`} aria-hidden="true" />
      {children}
    </>
  );
}
export function Alert({
  title,
  children,
  kind = "error",
}: {
  title: string;
  children: Child;
  kind?: "error" | "warn" | "ok";
}) {
  return (
    <div class={`alert alert-${kind} alert-page`} role={kind === "error" ? "alert" : undefined}>
      <b>{title}</b>
      <p>{children}</p>
    </div>
  );
}
export function Empty({ title, children }: { title: string; children?: Child }) {
  return (
    <div class="empty">
      <b>{title}</b>
      {children && <p>{children}</p>}
    </div>
  );
}
export function Ledger({ headings, children }: { headings: string[]; children: Child }) {
  return (
    <table class="ledger ledger-stack">
      <thead>
        <tr>
          {headings.map((heading) => (
            <th scope="col" key={heading}>
              {heading}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}
/** Cells after the first one, labelled for the narrow layout. */
export function Cells({ of, headings }: { of: Child[]; headings: string[] }) {
  return (
    <>
      {of.map((cell, index) => (
        <td data-label={headings[index + 1]} key={headings[index + 1]}>
          {cell}
        </td>
      ))}
    </>
  );
}
export function Facts({ of, className }: { of: [string, Child][]; className: string }) {
  return (
    <dl class={className}>
      {of.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
