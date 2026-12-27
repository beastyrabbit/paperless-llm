# Operation

## Processing and recovery

The first page has a switch, "Automatik". It is off after the installation, also after
the upgrade from 1.0.0:

- **Off:** only documents you start yourself are sent to Mistral and the models. Start
  them by number on the first page, or from the list under `/ablauf?stand=offen`. The tag
  `ai:requested` and the weekly link job do nothing.
- **On:** every document that is added after the first start is processed, including those
  that arrived while the switch was off. The tag `ai:requested` asks for another run.

Turning it off takes back what has not begun. Running documents are finished.

The image with the plugin sets `PAPERLESS_MISTRAL_ON_REQUEST=true`. If you install the plugin
in another way, set it yourself. Without it, the plugin sends every new document to Mistral
during the import, whatever the switch says. The commands `calibrate` and `links` are started by
hand and work in both positions.

For a second run, use "Noch einmal durchlaufen lassen" on the page of the document.

Each step is saved in SQLite, so a retry continues without repeating finished
provider calls. The service distinguishes two kinds of problems:

- **A service does not answer** (network errors, HTTP 408, 429 and 5xx, a refused
  key). The document waits and is tried again for as long as it takes, at most one
  hour apart.
- **A model gives unusable answers.** After three attempts the document gets
  `ai:failed` and is listed at the top of `/ablauf`. "Noch einmal versuchen" continues
  after the last finished step.

Changing the configuration restarts unfinished documents from the first step.

Keep the SQLite database on durable local storage. Losing it loses
the record of which values a person has changed. Those may then be corrected again.

## Documents without text

Only Mistral reads documents. If it cannot, the plugin stores the document with a
marker such as `[OCR pending: ...]` as its text. The original is safe in Paperless.
This service looks for the markers, asks Paperless to read the document, repeats that
once an hour, and starts the fields when the text is there.

A document in which Mistral finds no text, for example a photo, is finished without
fields. A document Mistral cannot read, because the file is unusable or because five
attempts broke off, is listed as stuck in `/ablauf`. "Noch einmal versuchen" reads it again.
See the [plugin documentation](../../ocr-plugin/README.md#documents-without-text).

## Old documents

Documents from before the first start wait until you start them on the first page: one by its
number or its address in Paperless, the next ten, or all. Check the first results on the
pages of the documents. They show every written value, the previous one and the passage it
was read from.

Mistral reads each old document again first. The service sets its text to
`[OCR pending: not read yet]`, keeps a copy of the old text until the new one is there,
and asks Paperless to reprocess the document. At most ten documents wait at a time, so
the archive stays searchable. New documents always go first. The page budget of the
plugin (`PAPERLESS_MISTRAL_PAGES_PER_DAY`) limits how many documents a day are read.

A document Mistral finds no text in or cannot read gets its old text back, but no field
is filled from it. Files Mistral does not read, such as e-mails, keep their text and are
processed with it. So are documents that Mistral has already read for version 1.0.0.

## Models

| Setting | Task |
| --- | --- |
| `decision.model` | Chooses type, tags, storage path and select fields |
| `llm.cloud.model` | Searches the sender, reads all other fields |
| `llm.cloud.checkModel` | Decides about new and replaced types and senders, doubtful values and links |

Without `checkModel` the normal model does both.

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

- **Document type and sender:** missing entries are created, but only after the
  stronger model has looked for an existing one. Add your own names under
  `owner.names`, so that the recipient is never taken for the sender.
- **Existing values:** values from before the first run may be wrong and are corrected.
  The stronger model decides. Only the title is up to the normal model, which keeps a
  good one. Tags, storage path, select and yes/no fields that are set stay as they are. A
  value you change afterwards always stays, also if you remove it.
- **Tags:** only existing tags are added. None are removed.
- **Storage path:** chosen from the existing paths. Paths are never created.
- **Custom fields:** all kinds except document links, which have their own job. A
  field without a value in the document stays as it is in Paperless. `string` is
  limited to 128 characters by Paperless.

## Document links

The link job is separate from metadata processing. It has its own schedule, runs
even with polling disabled, but not while "Automatik" is off. A failure affects neither import nor metadata.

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
same correspondent, the link is written. Otherwise the stronger model decides. Numbers
shorter than `minLength` or shared by more than `maxGroupSize` documents are
ignored, which keeps customer numbers from linking everything.

The job only adds links. It does not repeat a link you removed or a pair it has rejected.
Documents that wait for metadata processing are left for the next run. `/einstellungen`
shows the last runs and starts one. A failed run is repeated after one day. Try the rules first with
`node dist/cli.js links --dry-run`.

## Upgrading from 1.0.0

Install the plugin in Paperless as well. Without it, nothing reads new documents with
Mistral.

- `llmRouting` for single document types is gone. Every document you start or that starts by
  itself goes to the model under `llm.defaultProvider`, also if its type used to be `local` or
  `none`. To keep documents away from the cloud language model, set
  `defaultProvider: local`. Mistral and the decision model still receive them.
- `documentTypes` stops startup if it is not empty. All Paperless fields are filled
  now. Move descriptions and restrictions to `fields`.
- `stagingMode: document` stops startup, because ignoring it would write fields that
  used to wait for a person.
- A configuration without `decision` stops startup, because documents would go to another
  provider. Add `decision` as in `config.example.yaml` and set `DECISION_API_KEY` to an
  OpenRouter key. `JEV_API_KEY` is no longer read, and the old thresholds do not carry
  over.
- `ocr`, `stagingMode: dependency_aware` and `polling.maxAttempts` are ignored with a
  startup warning for one release. Remove them after the new version runs, not before:
  1.0.0 requires `ocr`.
- `MISTRAL_API_KEY` is no longer read. The key belongs to Paperless.

The database migration keeps verified field changes and which documents Mistral has
read. The rest is deleted, and every document counts as not processed yet.
Version 1.0.0 cannot open the migrated database.

## Deployment

Mount config.yaml read-only and `/app/data` persistently. Keep the app behind
your authenticated reverse proxy on a private network; the application does not
provide its own identity system. Forward the original host and X-Forwarded-Proto so browser Origin
checks match. The single-container deployment replaces the old separate web and
backend services, so update deployment manifests before rollout.

`APP_VERSION` and `APP_REVISION` are Docker build arguments. The container
health check uses `${PORT:-3765}` on `127.0.0.1`. If you change `server.port`,
set `PORT` and the container port mapping to match.
