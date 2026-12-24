# Operation

## Processing and recovery

The worker processes documents that carry the `ai:requested` tag. It saves each
step in SQLite, so a retry continues without repeating finished provider calls.
Network errors and HTTP 408, 429 and 5xx responses are retried with backoff up to
`polling.maxAttempts`. After that the document gets `ai:failed`; retry it in
Activity. If the document text changed in the meantime, request processing again.

Keep the SQLite database on durable local storage. Losing it loses review and
ownership history. Non-empty metadata then receives human-edit protection.

## Fields

- **Document type:** a type already set in Paperless is used as it is. It decides
  which custom fields apply.
- **Date:** Paperless always sets one and falls back to the import day. Only that
  fallback is replaced automatically. Any other difference waits for review.
- **Storage path:** chosen from the existing paths. Paths are never created.
- **Custom fields:** `documentTypes.<type>.openFields` accepts the kinds `string`,
  `longtext`, `url`, `date`, `monetary`, `integer`, `float`, `boolean` and
  `select`. Optional fields are read too. A field without a value in the document
  stays as it is in Paperless. `string` is limited to 128 characters by Paperless.
- **Type found late:** if only the language model recognises the type, its fields
  are read in one additional pass. If you approve the type in review, the document
  is requested again so that its fields are read.

A new run replaces the values an earlier run left for review. Values you approved
in review are treated like your own edits.

## Document links

The link job is separate from metadata processing. It has its own schedule, runs
even with polling disabled, and calls no AI provider. A failure affects neither
import nor metadata.

```yaml
documentLinks:
  enabled: true
  intervalDays: 7
  fields:
    Related documents: # custom field of type "document link"
      matchFields: [invoice_number, contract_number]
      minLength: 6
      maxGroupSize: 10
```

Two documents belong together if a number from a `matchFields` field of one
appears in the text or in the same kind of field of the other. If both have the
same correspondent, the link is written. Otherwise it waits in Review. Numbers
shorter than `minLength` or shared by more than `maxGroupSize` documents are
ignored, which keeps customer numbers from linking everything.

The job only adds links. It does not repeat a link you rejected or removed.
Documents that wait for metadata processing are left for the next run. Runs appear
in Activity. A failed run is repeated after one day. Try the rules first with
`node dist/cli.js links --dry-run`.

## Review

Jev picks from bounded catalog shortlists. New entities are proposals, never
automatic creations. Approving or mapping one proposal resolves its waiting
documents. Rejected entity names remain deduplicated.

Every field is held if the document type is unresolved. Once the type passes,
independent passing fields can apply. Titles wait for their template inputs. A
second read before writes catches edits made since staging.

Review approvals use the staged original value as a precondition. If someone
changed it in Paperless after staging, the service keeps the staged item instead
of overwriting the newer value. Unrelated tags and custom fields are preserved.

## Upgrading from 1.0.0

OCR and catalog consolidation were removed. The configuration keys `ocr`,
`stagingMode: dependency_aware` and `jev.thresholds.consolidation` are ignored
with a startup warning for one release. Remove them after the new version runs,
not before: 1.0.0 requires `ocr`. `stagingMode: document` stops startup, because
ignoring it would write fields that used to wait for review. `MISTRAL_API_KEY`
is no longer read.

The database migration deletes OCR state, aliases, merge proposals and catalog
jobs. Metadata jobs, name proposals and verified field changes are kept. Version
1.0.0 cannot open the migrated database.

## Deployment

Mount config.yaml read-only and `/app/data` persistently. Keep the app behind
your authenticated reverse proxy on a private network; the application does not
provide its own identity system. Forward the original host and X-Forwarded-Proto so browser Origin
checks match. The single-container deployment replaces the old separate web and
backend services, so update deployment manifests before rollout.

`APP_VERSION` and `APP_REVISION` are Docker build arguments. The container
health check uses `${PORT:-3765}` on `127.0.0.1`. If you change `server.port`,
set `PORT` and the container port mapping to match.
