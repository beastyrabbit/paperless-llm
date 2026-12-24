import type { Child } from "hono/jsx";
import type { Shell } from "../model.js";
import { dateText } from "../text.js";
import { Alert } from "./components.js";

export type Page = "uebersicht" | "pruefen" | "verlauf" | "einstellungen";
const tabs: [Page, string, string][] = [
  ["uebersicht", "/", "Übersicht"],
  ["pruefen", "/pruefen", "Prüfen"],
  ["verlauf", "/verlauf", "Verlauf"],
  ["einstellungen", "/einstellungen", "Einstellungen"],
];
/** What the last action did. The code comes back in the address after a form was sent. */
export const notices: Record<string, string> = {
  gespeichert: "Deine Entscheidung ist gespeichert.",
  teilweise:
    "Nicht alles konnte geschrieben werden, weil sich Werte in Paperless geändert haben. Der Rest ist gespeichert.",
  versuch: "Der neue Versuch ist eingeplant.",
  abgeschlossen: "Das Dokument bleibt ohne Text.",
  stapel: "Der Stapel ist eingeplant.",
  gestoppt: "Der Stapel ist angehalten.",
  lauf: "Die Verknüpfung startet in der nächsten Minute.",
};
function Tab({ page, shell, active }: { page: (typeof tabs)[number]; shell: Shell; active: Page }) {
  const [key, href, text] = page;
  return (
    <a class="tab" href={href} aria-current={active === key ? "page" : undefined}>
      {text}
      {key === "pruefen" && shell.decisions > 0 && <span class="tab-count">{shell.decisions}</span>}
      {key === "verlauf" && shell.counts.fehler > 0 && (
        <span class="tab-count tab-count-alert">{shell.counts.fehler}</span>
      )}
    </a>
  );
}
export function Layout({
  title,
  active,
  lede,
  action,
  summary,
  shell,
  notice,
  refresh,
  children,
}: {
  title: string;
  active: Page;
  lede: string;
  action?: Child;
  summary?: Child;
  shell: Shell;
  notice?: string;
  /** Keeps the page current while it is open. */
  refresh?: boolean;
  children?: Child;
}) {
  const live = refresh
    ? {
        "hx-get": "/",
        "hx-trigger": "every 30s",
        "hx-select": "#main",
        "hx-swap": "outerHTML",
      }
    : {};
  return (
    <html lang="de">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title} | Paperless Local LLM</title>
        <link rel="stylesheet" href="/assets/styles.css" />
        <script src="/assets/htmx.min.js" defer />
      </head>
      <body>
        <a class="skip" href="#main">
          Zum Inhalt
        </a>
        <div class="desk">
          <header class="masthead">
            <a class="brand" href="/">
              <svg class="brand-mark" viewBox="0 0 8 15" aria-hidden="true">
                <circle cx="4" cy="3" r="2.5" fill="currentColor" />
                <circle cx="4" cy="12" r="2.5" fill="currentColor" />
              </svg>
              Paperless Local LLM
            </a>
            <p class="masthead-state">
              {shell.total.toLocaleString("de-DE")} Dokumente im Archiv
              <a href={shell.externalUrl}>Paperless öffnen</a>
            </p>
          </header>
          <nav class="tabs" aria-label="Bereiche">
            {tabs.map((page) => (
              <Tab key={page[0]} page={page} shell={shell} active={active} />
            ))}
          </nav>
          <main class="sheet" id="main" {...live}>
            <header class="letterhead">
              <div>
                <h1>{title}</h1>
                <p class="lede">{lede}</p>
                {action && <div class="lede-action">{action}</div>}
              </div>
              {summary}
            </header>
            {notice && notices[notice] && (
              <Alert kind="warn" title="Erledigt">
                {notices[notice]}
              </Alert>
            )}
            {shell.unavailable && (
              <Alert title="Paperless antwortet nicht">
                Du siehst den Stand von {dateText(shell.synced)}. Speichern geht erst wieder, wenn
                Paperless erreichbar ist.
              </Alert>
            )}
            {children}
          </main>
          <footer class="colophon">
            <span>Paperless Local LLM {process.env.APP_VERSION ?? "0.1.0"}</span>
            <span>
              Konfiguration <code>{shell.configHash.slice(0, 12)}</code>
            </span>
            <a href="/datenschutz">Datenschutz</a>
            <a href="/impressum">Impressum</a>
            <a href="/privacy">Privacy</a>
            <a href="/legal-notice">Legal notice</a>
          </footer>
        </div>
      </body>
    </html>
  );
}
