# Paperless Local LLM

Metadata processing for Paperless-ngx 3.5.1. One Node process serves the review
UI, runs the polling worker, and journals work in SQLite.

It fills the title, date, correspondent, document type, storage path, tags and
every custom field that exists in Paperless, in this order:

1. **Text.** The Paperless parser plugin in [ocr-plugin](ocr-plugin/README.md)
   reads every document with Mistral OCR. There is no other text recognition. A
   document Mistral cannot read right now waits in a queue.
2. **Choices.** Gemini Decision 2 picks the type, sender, tags, storage path and all
   select fields from what exists in Paperless.
3. **New names.** Where no type or sender fits, a language model checks the whole
   catalog again. Only then does it propose a new entry, which you decide on.
4. **Remaining fields.** Once type and sender are settled, the language model reads
   the title, date, numbers, amounts and texts as structured output.

Before anything is written, a gate checks quotes, value types and the choice among
several candidates. What is not certain waits for you. An optional weekly job fills
document-link fields without AI.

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

- `/` shows where all documents of the archive stand.
- `/pruefen` lists what waits for your decision.
- `/verlauf` shows every document with its steps and errors.
- `/einstellungen` shows the configuration, read-only.

Create the configured `ai:requested` tag in Paperless and add it to a document to
request processing. A Paperless workflow can set it on every new document. Old
documents can be processed in batches from the overview. Configure service tags
with native matching disabled.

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

Polling is disabled in the example. Enable it deliberately before starting
unattended work. Existing non-empty metadata is preserved for review.

Environment secrets are `PAPERLESS_TOKEN`, `DECISION_API_KEY`, `LLM_API_KEY`, and optional `LOCAL_LLM_API_KEY`. Configuration comes from
`PAPERLESS_LLM_CONFIG` or `./config.yaml`; the database path comes from
`PAPERLESS_LLM_DB` or `./data/paperless.db`.

```sh
pnpm build
pnpm start
# Or, with config.yaml and an environment file prepared:
docker compose up --build
```

See [operation](docs/user/operation.md) for recovery, review actions, and upgrades,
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

`links` runs the document-link job once. With `--dry-run` it only counts what it
would link or hold. It calls no AI provider.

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
The four bilingual legal routes retain the standalone renderer.
