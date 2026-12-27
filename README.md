# Paperless Local LLM

Metadata processing for Paperless-ngx 3.6.3. One Node process serves the web
UI, runs the polling worker, and journals work in SQLite.

It fills the title, date, correspondent, document type, storage path, tags and
every custom field that exists in Paperless. Nobody has to confirm anything:

1. **Text.** The Paperless parser plugin in [ocr-plugin](ocr-plugin/README.md)
   reads every document with Mistral OCR. There is no other text recognition. A
   document Mistral cannot read right now waits in a queue.
2. **Choices.** Gemini Decision 2 picks the type, tags, storage path and all select
   fields from what exists in Paperless.
3. **Sender.** A small language model finds the sender with a fuzzy search tool, so
   the number of senders does not matter.
4. **Remaining fields.** The same model reads the title, date, numbers, amounts and
   texts as structured output.
5. **Second opinion.** A stronger model decides wherever the first answer is not enough:
   before a type or sender is created or replaced, and about values that are doubtful
   or differ from Paperless. What it cannot show in the text is not written.

What a person changes after the service has written a value always stays.
An optional weekly job links documents that share a number.

The plugin runs inside Paperless and is licensed under GPL-3.0-or-later.

## Run

Use Node 24 LTS and pnpm 9.15:

```sh
pnpm install --frozen-lockfile
cp config.example.yaml config.yaml
# Edit URLs and your own names. Inject secrets into the environment.
pnpm dev
```

The application listens on port 3765. Its interface is German:

- `/` shows the workflow as a line with five stops and how many documents wait, are being
  processed, are stuck or are finished. It also starts documents.
- `/ablauf` shows where every single document is right now, and why it waits.
- `/dokumente/<number>` lists what each step found in one document, what was written, and
  what was there before.
- `/einstellungen` shows the configuration.

After the installation nothing starts by itself. Start single documents by their number,
look at the results, and then turn on the automatic mode on the first page. From then on
new documents are processed as they arrive. Old ones wait until you start them. Mistral
reads each old document again before its fields are filled.

Production deployments should run behind an authenticated reverse proxy. The UI
has no built-in login. Docker Compose publishes port 3765 on `127.0.0.1` only.
An empty `server.allowedHosts` accepts only loopback `Host` headers (`localhost`,
`127.0.0.1`, `[::1]`) across GET and POST regardless of `server.host` (exempting
`GET /health` for kubelet probes). Configure `server.allowedHosts`, for example
`["paperless-llm.example.org", "paperless-local-llm.documents.svc.cluster.local"]`,
when deploying behind a reverse proxy or cluster Service. Entries can include a
port for an exact host-and-port match. Same-origin checks apply to every POST.

The decision model is called through the OpenRouter Decisions API with your
OpenRouter key in `DECISION_API_KEY`. The thresholds under `decision.thresholds` are
starting values. `calibrate` shows how often the model is right on your documents.

Polling is disabled in the example. Nothing is processed until you enable it.

Environment secrets are `PAPERLESS_TOKEN`, `DECISION_API_KEY`, `LLM_API_KEY`, and optional `LOCAL_LLM_API_KEY`. Configuration comes from
`PAPERLESS_LLM_CONFIG` or `./config.yaml`; the database path comes from
`PAPERLESS_LLM_DB` or `./data/paperless.db`.

```sh
pnpm build
pnpm start
# Or, with config.yaml and an environment file prepared:
docker compose up --build
```

See [operation](docs/user/operation.md) for recovery, old documents and upgrades,
and [development](docs/dev/development.md) for architecture and verification.

## Commands

```sh
pnpm cli serve
pnpm cli calibrate
pnpm cli links --dry-run
pnpm cli links
```

`calibrate` reads existing document metadata as a comparison baseline. It calls
the decision model, reports the token usage, and does not write Paperless metadata.

`links` runs the document-link job once. With `--dry-run` it only counts pairs and calls
no model.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
node --experimental-strip-types --test scripts/release/*.test.mts
pnpm check:ref-artifacts
pnpm check:artifact
```

All automated tests use mocked providers. `/health` checks the database;
`/version` and `/api/version` return `{version, revision}` from the image build.
