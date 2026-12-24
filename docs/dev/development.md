# Development

`src/config` validates strict YAML and computes a canonical SHA-256 config hash.
`src/db` owns the journal tables (jobs, proposals, changes), a local list of all
documents for the pages, and numbered transactional SQL migrations.
SQLite uses WAL, FULL synchronous writes, and foreign-key enforcement.

`src/paperless` implements the 3.5.1 document API, delta tag mutations, catalogs,
reprocessing and task polling. `src/providers` has isolated decision and OpenAI-compatible
clients. The language model answers through `response_format: json_schema` with
`strict: true`; it gets no tools. Provider errors never include response bodies,
which can contain document text.

`src/pipeline` holds the metadata steps, driven by `metadata.ts`:

| File | Step |
| --- | --- |
| `decide.ts` | The decision model chooses among everything that exists in Paperless |
| `resolve.ts` | The language model checks types and senders again where nothing fits |
| `extract.ts`, `fields.ts` | The language model reads the remaining fields |
| `gate.ts` | Quote, value type and a cross-check by the decision model decide between writing and asking |
| `apply.ts` | Writes with read-back, and all review decisions |
| `ocrQueue.ts`, `ocrState.ts` | Documents the plugin has marked as unread |
| `archive.ts` | Where each document stands, and batches of old documents |
| `worker.ts` | Transactional claims, lease heartbeats and backoff |

The markers in `ocrState.ts` are a contract with `ocr-plugin/src/paperless_ocr_mistral/state.py`.
Change both together.

`src/links` matches reference numbers and runs the document-link job on its own
timer. Its journal rows use the field name `link:<field>:<target id>`. All document
writes go through `PaperlessClient.exclusive`, because custom fields are replaced as
a whole list.

`src/web` renders Hono JSX on the server. Forms are ordinary POSTs that redirect;
only the overview refreshes itself with htmx. `text.ts` holds the German wording,
`model.ts` collects the data for a page, `guard.ts` checks requests: every
non-`/health` request needs an allowed `Host` (loopback only when
`server.allowedHosts` is empty), and every POST a matching Origin or Referer. No
secret values appear in the settings page. Views have no provider or database side
effects.

## Checks

Use Node 24 as pinned in `.node-version`; better-sqlite3 is a native dependency.
The build copies SQL migrations and static assets into dist. Run tests against
the compiled artifact or container whenever the build path changes.

Tests inject mocked fetch handlers. A global test guard rejects accidental live
network requests. Add stateful mocks for cross-request behavior, particularly
Paperless read-back verification and interrupted writes. Release-script tests
run directly with Node's TypeScript stripping.
The check:artifact command starts the built CLI with polling disabled, checks
every page and static asset through loopback HTTP, and verifies graceful SIGTERM.

Provider contracts:

- Paperless 3.5.1 source: https://github.com/paperless-ngx/paperless-ngx/tree/v3.5.1/src/documents
- Decisions API: https://openrouter.ai/docs/guides/features/decisions
- Limits of Gemini Decision: https://aistudio.google.com/docs/decisions

The decision model reports token counts; cost is recorded when supplied by the provider.
Never fabricate dollar estimates when the API does not report a cost.
