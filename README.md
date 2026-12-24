# Paperless Local LLM

Metadata processing for Paperless-ngx 3.5.1. One Node process serves the review
UI, runs the polling worker, and journals work in SQLite.

The service reads the text Paperless already stores. It does not perform OCR. The
separate Paperless parser plugin in [ocr-plugin](ocr-plugin/README.md) does that
with Mistral. It is installed in Paperless and licensed under GPL-3.0-or-later.
TypeSafe Jev classifies closed-set metadata. An OpenAI-compatible cloud or local
endpoint extracts only the applicable open fields. A bounded gate checks source
quotes, types, catalog duplicates, and selected semantic claims before applying
changes.

It fills the title, date, correspondent, document type, storage path, curated tags
and every custom field configured for the document type. An optional weekly job
fills document-link fields, separately from metadata processing.

## Run

Use Node 24 LTS and pnpm 9.15:

```sh
pnpm install --frozen-lockfile
cp config.example.yaml config.yaml
# Edit URLs and document schemas. Inject secrets into the environment.
pnpm dev
```

The application listens on port 3765. Review documents at `/`, jobs at
`/activity`, and read-only configuration at `/config`.
Create the configured `ai:requested` tag in Paperless and add it to a document to
request metadata processing. Configure service tags with native matching disabled.

Production deployments should run behind an authenticated reverse proxy. The UI
has no built-in login. Docker Compose publishes port 3765 on `127.0.0.1` only.
An empty `server.allowedHosts` accepts only loopback `Host` headers (`localhost`,
`127.0.0.1`, `[::1]`) across GET and POST regardless of `server.host` (exempting
`GET /health` for kubelet probes). Configure `server.allowedHosts`, for example
`["paperless-llm.example.org", "paperless-local-llm.documents.svc.cluster.local"]`,
when deploying behind a reverse proxy or cluster Service. Entries can include a
port for an exact host-and-port match. Same-origin checks apply to every POST.

TypeSafe Jev can be called directly (`https://api.typesafe.ai/v1/systemone`,
model `jev-latest`) or through OpenRouter (`https://openrouter.ai/api/v1/systemone`,
model `typesafe/jev-latest`, with `JEV_API_KEY` set to your OpenRouter key).

Polling is disabled in the example. Enable it deliberately before starting
unattended work. Existing non-empty metadata is preserved for review.

Environment secrets are `PAPERLESS_TOKEN`, `JEV_API_KEY`, `LLM_API_KEY`, and optional `LOCAL_LLM_API_KEY`. Configuration comes from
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
Jev, reports the token usage, and does not write Paperless metadata.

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
