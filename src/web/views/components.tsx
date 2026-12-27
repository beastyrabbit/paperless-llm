import type { Child } from "hono/jsx";
import type { Standing } from "../../pipeline/archive.js";

const paths = {
  external: "M6.5 3.5h-3v9h9v-3M9.5 3.5h3v3M12.5 3.5l-5.2 5.2",
  forward: "M6 3.5 10.5 8 6 12.5",
  back: "M10 3.5 5.5 8 10 12.5",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
  warning: "M8 2.5 14.2 13H1.8ZM8 6.6v3M8 11.3v.1",
  again: "M13 8a5 5 0 1 1-1.6-3.7M13 2.8v2.6h-2.6",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg class={`icon icon-${name}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
/** One document. Its look says what happens to it. */
export function Sheet({ standing }: { standing: Standing }) {
  const moves = standing === "laeuft" || standing === "liest";
  return (
    <span class={`sheet sheet-${standing}`}>
      <svg viewBox="0 0 18 23" aria-hidden="true">
        <path class="sheet-page" d="M1.2 1.2h9.6l6 6v14.6H1.2z" />
        <path class="sheet-fold" d="M10.8 1.2v6h6" />
      </svg>
      {moves && <i />}
    </span>
  );
}
export function Message({
  title,
  kind = "error",
  actions,
  children,
}: {
  title: string;
  kind?: "error" | "note";
  actions?: Child;
  children: Child;
}) {
  return (
    <section class={`message message-${kind}`} role={kind === "error" ? "alert" : undefined}>
      <Icon name={kind === "error" ? "warning" : "check"} />
      <div>
        <h2>{title}</h2>
        <p>{children}</p>
      </div>
      {actions && <div class="row">{actions}</div>}
    </section>
  );
}
/** A button that sends one thing to the service. */
export function Action({
  to,
  strong,
  confirm,
  name,
  value,
  children,
}: {
  to: string;
  strong?: boolean;
  /** Asks this before anything is sent. */
  confirm?: string;
  name?: string;
  value?: string | number;
  children: Child;
}) {
  const ask = confirm ? { onsubmit: `return confirm(${JSON.stringify(confirm)})` } : {};
  return (
    <form method="post" action={to} {...ask}>
      <button class={strong ? "btn btn-strong" : "btn"} type="submit" name={name} value={value}>
        {children}
      </button>
    </form>
  );
}
export function PaperlessLink({ url, id }: { url: string; id: number }) {
  return (
    <a class="btn" href={`${url}/documents/${id}/details`}>
      In Paperless öffnen
      <Icon name="external" />
    </a>
  );
}
/** Names with what belongs to them, one below the other. */
export function Values({ children }: { children?: Child }) {
  return <dl class="values">{children}</dl>;
}
export function Value({ name, children }: { name: string; children?: Child }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
/**
 * Keeps a part of the page current while something happens on it. `also` names further parts that
 * are taken from the same answer.
 */
export function Live({
  from,
  every,
  also,
  children,
}: {
  from: string;
  /** Seconds. Without it the part stands still. */
  every?: number;
  also?: string;
  children?: Child;
}) {
  const refresh = every
    ? {
        "hx-get": from,
        "hx-trigger": `every ${every}s`,
        "hx-select": "#live",
        "hx-swap": "outerHTML",
        "hx-select-oob": ["#top-state", "#open-count", also].filter(Boolean).join(","),
      }
    : {};
  return (
    <div id="live" {...refresh}>
      {children}
    </div>
  );
}
