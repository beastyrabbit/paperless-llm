# Operation

## Processing and recovery

The worker processes documents that carry the `ai:requested` tag. To have every new
document processed, add a Paperless workflow that sets this tag when a document is
added.

Each step is saved in SQLite, so a retry continues without repeating finished
provider calls. The service distinguishes two kinds of problems:

- **A service does not answer** (network errors, HTTP 408, 429 and 5xx, a refused
  key). The document waits and is tried again for as long as it takes, at most one
  hour apart.
- **A model gives unusable answers.** After three attempts the document gets
  `ai:failed` and is listed at the top of `/verlauf`. "Jetzt versuchen" continues
  after the last finished step.

Changing the configuration restarts unfinished documents from the first step.

Keep the SQLite database on durable local storage. Losing it loses review and
ownership history. Non-empty metadata then receives human-edit protection.

## Documents without text

Only Mistral reads documents. If it cannot, the plugin stores the document with a
marker such as `[OCR pending: ...]` as its text. The original is safe in Paperless.
This service looks for the markers, asks Paperless once an hour to read the
document again, and starts the fields when the text is there.

`/verlauf` shows the reason. Two cases need you:

- **Mistral found no text**, for example on a photo. Finish the document without
  text, or have it read again.
- **Reading is blocked**, because the file is unusable or because five attempts broke
  off and may have been charged. See the
  [plugin documentation](../../ocr-plugin/README.md#documents-without-text).

Documents that were read by another OCR keep their text. To have Mistral read them,
use "Reprocess" in Paperless.

## Old documents

The overview counts documents the service has never worked on and processes them in
batches, the newest first. A batch pauses while 20 documents wait for your decision.
Stopping it takes back what has not started.

## Fields

The fields come from Paperless. A new custom field is filled without configuration.
Rules under `fields` are optional:

```yaml
owner:
  names: [Alex Example]   # the recipient, never the sender
fields:
  Invoice total:
    description: Gross amount to pay, including tax
    documentTypes: [Invoice]   # only for these types
  Private note:
    ignore: true               # never touched
tags:
  curated:
    finance: Financial and banking documents   # what the tag means
  ignore: [inbox]                              # never set
```

- **Document type and sender:** an entry already set in Paperless is used as it is.
  Add your own names under `owner.names`, so that the recipient is never taken for
  the sender.
- **Date:** Paperless always sets one and falls back to the import day. Only that
  fallback is replaced automatically. Any other difference waits for review.
- **Tags:** only existing tags are added. None are removed.
- **Storage path:** chosen from the existing paths. Paths are never created.
- **Custom fields:** all kinds except document links, which have their own job. A
  field without a value in the document stays as it is in Paperless. `string` is
  limited to 128 characters by Paperless.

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
Documents that wait for metadata processing are left for the next run. The overview
shows the last run. A failed run is repeated after one day. Try the rules first with
`node dist/cli.js links --dry-run`.

## Review

`/pruefen` collects three kinds of questions:

- **New names.** Two checks found no fitting type or sender. Create the proposed
  entry, pick an existing one, or leave the field empty. The decision applies to
  every document that waits for this name. The remaining fields are read afterwards.
- **Fields.** Values that were not certain, or that differ from what Paperless
  already holds. Accept, discard or leave each one open.
- **Links.** Two documents share a number but not a known sender.

New types and senders are never created without you.

Approvals use the staged original value as a precondition. If someone changed it in
Paperless after staging, the service keeps the staged item instead of overwriting
the newer value. Unrelated tags and custom fields are preserved.

## Upgrading from 1.0.0

Install the plugin in Paperless as well. Without it, nothing reads new documents with
Mistral.

- `documentTypes` stops startup if it is not empty. All Paperless fields are filled
  now. Move descriptions and restrictions to `fields`.
- `stagingMode: document` stops startup, because ignoring it would write fields that
  used to wait for review.
- A configuration without `decision` stops startup, because documents would go to another
  provider. Add `decision` as in `config.example.yaml` and set `DECISION_API_KEY` to an
  OpenRouter key. `JEV_API_KEY` is no longer read, and the old thresholds do not carry
  over.
- `ocr`, `stagingMode: dependency_aware` and `polling.maxAttempts` are ignored with a
  startup warning for one release. Remove them after the new version runs, not before:
  1.0.0 requires `ocr`.
- The new version does not start while 1.0.0 has unfinished OCR. The error lists the
  documents, and nothing is changed. Start 1.0.0 again and let it finish them. A
  document in state `uncertain` needs a confirmed retry there. For a document that no
  longer exists, stop the service and run this on its database:
  `UPDATE sources SET ocr_status='skipped' WHERE doc_id=<id>; UPDATE jobs SET state='failed' WHERE stage='ocr' AND doc_id=<id>;`
- `MISTRAL_API_KEY` is no longer read. The key belongs to Paperless.

The database migration deletes OCR state, aliases, merge proposals and catalog
jobs, and open proposals for new tags. Metadata jobs, other name proposals and verified
field changes are kept. Version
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
