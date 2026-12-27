import type { Child } from "hono/jsx";
import type { Shell } from "../model.js";
import { dateText } from "../text.js";
import { Message } from "./components.js";

export type Page = "uebersicht" | "ablauf" | "einstellungen";
const tabs: [Page, string, string][] = [
  ["uebersicht", "/", "Übersicht"],
  ["ablauf", "/ablauf", "Ablauf"],
  ["einstellungen", "/einstellungen", "Einstellungen"],
];
/** What the last action did. The code comes back in the address after a form was sent. */
export const notices: Record<string, { title: string; text: string }> = {
  versuch: { title: "Eingeplant", text: "Der neue Versuch startet gleich." },
  dokument: { title: "Eingeplant", text: "Das Dokument kommt als Nächstes dran." },
  stapel: { title: "Eingeplant", text: "Die Dokumente starten gleich." },
  gestoppt: { title: "Angehalten", text: "Was noch nicht begonnen hatte, ist zurückgenommen." },
  lauf: { title: "Eingeplant", text: "Die Verknüpfung startet in der nächsten Minute." },
  an: { title: "Automatik ist an", text: "Neue Dokumente starten ab jetzt von selbst." },
  aus: {
    title: "Automatik ist aus",
    text: "Ab jetzt startet nur, was du selbst startest. Begonnenes wird noch fertig.",
  },
};
const unfinished = ({ counts }: Shell) =>
  counts.laeuft + counts.liest + counts.wartet + counts.fehler;

export function Layout({
  title,
  active,
  shell,
  notice,
  children,
}: {
  title: string;
  active: Page;
  shell: Shell;
  notice?: string;
  children?: Child;
}) {
  const open = unfinished(shell);
  const said = notice ? notices[notice] : undefined;
  return (
    <html lang="de">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="dark" />
        <title>{title} | Paperless Local LLM</title>
        <link rel="stylesheet" href="/assets/styles.css" />
        <script src="/assets/htmx.min.js" defer />
      </head>
      <body>
        <a class="skip" href="#main">
          Zum Inhalt
        </a>
        <header class="top">
          <div class="top-in">
            <a class="brand" href="/">
              paperless-llm
            </a>
            <nav aria-label="Hauptnavigation">
              {tabs.map(([page, href, name]) => (
                <a key={page} href={href} aria-current={page === active ? "page" : undefined}>
                  {name}
                  {page === "ablauf" && (
                    <span id="open-count">
                      {open > 0 && (
                        <span class="badge" title={`${open} nicht fertig`}>
                          {open}
                        </span>
                      )}
                    </span>
                  )}
                </a>
              ))}
            </nav>
            <p class="top-state" id="top-state">
              Automatik {shell.automatic ? "an" : "aus"}
            </p>
          </div>
        </header>
        <main id="main">
          {said && (
            <Message kind="note" title={said.title}>
              {said.text}
            </Message>
          )}
          {shell.unavailable && (
            <Message title="Paperless antwortet nicht">
              Du siehst den Stand von {dateText(shell.synced)}. Sobald Paperless wieder da ist, geht
              es von selbst weiter.
            </Message>
          )}
          {children}
        </main>
      </body>
    </html>
  );
}
export function ErrorPage({
  active,
  shell,
  message,
}: {
  active: Page;
  shell: Shell;
  message: string;
}) {
  const [, href, name] = tabs.find(([page]) => page === active) ?? ["", "/", "Übersicht"];
  return (
    <Layout title="Nicht ausgeführt" active={active} shell={shell}>
      <h1>Das ging nicht</h1>
      <Message title="Es hat sich nichts geändert">
        {message} <a href={href}>Zurück zu {name}</a>
      </Message>
    </Layout>
  );
}
