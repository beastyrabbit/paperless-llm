# paperless-ocr-mistral

A parser plugin for [Paperless-ngx](https://github.com/paperless-ngx/paperless-ngx)
that reads every document with [Mistral OCR](https://docs.mistral.ai/studio/document-processing/basic_ocr).
It always uses the current model, `mistral-ocr-latest`. There is no fallback to
Tesseract: a document that Mistral cannot read right now waits.

Tested against Paperless-ngx 3.6.3. The parser plugin interface exists since 3.1.

## What it does

- All PDFs and images go to Mistral, including PDFs that already contain text.
- Pages are straightened first if `PAPERLESS_OCR_DESKEW` or
  `PAPERLESS_OCR_ROTATE_PAGES` is on. If a document has more
  pages than `PAPERLESS_OCR_PAGES` allows, only images of the allowed pages are sent.
- The archive file keeps the page images. Only an invisible text layer is added.
  Deskewing redraws a page, as it does in Paperless itself.
- Tables stay in the document text as Markdown tables.

Supported files: PDF, PNG, JPEG, TIFF, BMP, GIF, WebP and HEIC.

**Documents leave your server.** They are sent to Mistral.

## Install

Build an image that contains the plugin:

```sh
cd ocr-plugin
docker build --build-arg PAPERLESS_VERSION=3.6.3 -t paperless-ngx-mistral:3.6.3 .
```

Releases of paperless-llm publish the same image as
`ghcr.io/beastyrabbit/paperless-llm:paperless-ngx-<Paperless version>-<release>`.

The build fails if the plugin cannot be loaded by that Paperless version. After
the start, the log shows `Loaded third-party parser 'Mistral OCR'` as soon as the
first document is processed.

Two Paperless settings decide whether Tesseract can ever run:

- `PAPERLESS_OCR_MODE=off` is set in the image. It keeps Paperless' own engine
  switched off even if the plugin could not be loaded. Do not override it, neither in
  the environment nor in the Paperless interface.
- `PAPERLESS_REMOTE_OCR_MODE` must stay `always`, its default. With any other value
  Paperless passes over this plugin.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAPERLESS_MISTRAL_API_KEY` | none | Documents wait until a key is set. |
| `PAPERLESS_MISTRAL_ON_REQUEST` | `false` | With `true` a new document is not sent during the import. It waits until paperless-llm, or "Reprocess" in Paperless, asks for it. The image sets it to `true`; use `false` if you run it without paperless-llm. |
| `PAPERLESS_MISTRAL_PAGES_PER_DAY` | `500` | Pages per UTC day. `0` sends nothing. |
| `PAPERLESS_MISTRAL_TIMEOUT` | `300` | Seconds a single network operation may take. |
| `PAPERLESS_MISTRAL_ENDPOINT` | `https://api.mistral.ai` | For a self-hosted service. |
| `PAPERLESS_MISTRAL_LEDGER` | `mistral-ocr.sqlite3` in `PAPERLESS_DATA_DIR` | Page ledger. |

With an unusable value nothing is sent and documents wait. The log names the setting.

## Documents without text

Paperless does not retry a failed import. The plugin therefore lets a new document in
and stores one of these lines as its text:

| Text | Meaning |
| --- | --- |
| `[OCR pending: reason]` | Mistral is unreachable, the page budget is used up, a setting is missing, or nobody has asked for the document yet. |
| `[OCR blocked: reason]` | Another attempt is pointless until someone has a look. |
| `[OCR blank]` | Mistral has read the document and found no text. |

[paperless-llm](../README.md) finds these documents and asks Paperless every hour to
read them again. Without it, use "Reprocess" in Paperless.

Text that is already there is never replaced by such a line. If reprocessing an old
document fails, Paperless reports the error and keeps the old text.

Only requests that certainly were not processed are repeated right away: failed
connections and HTTP 429, up to three times. After a timeout or a server error the
pages may already be charged. The same holds for a result that Paperless could not
save. These pages count towards the budget, and the next attempts wait 1, 6, 24 and 24 hours. After five such attempts the document is blocked. To
allow it again, use the checksum from its text or from its page in paperless-llm:

```sh
docker exec <container> paperless-ocr-mistral allow <checksum>
```

Without arguments the command prints the pages counted today and all documents whose
latest attempt gave no text. The ledger holds checksums, page counts and reasons. It
holds no names, no contents and no keys.

If only the archive file cannot be built, Mistral's text is kept and the document has
no archive file.

## Reading old documents with Mistral

Use "Reprocess" in Paperless. That replaces the text and the archive file.

## Development

Run these in `ocr-plugin/`. `./run-tests.sh` builds the image and runs the tests in it without network access.
No test calls Mistral. Lint with `uvx ruff check . && uvx ruff format --check .`.

OCRmyPDF needs an engine to measure how pages lie. That is the only use of the
Tesseract program: it reports an angle and never recognises text.

## License

GPL-3.0-or-later, like Paperless-ngx, whose code the plugin uses. The rest of this
repository is MIT-licensed. The approach was informed by
[jensfr1/paperless-mistral-ocr](https://github.com/jensfr1/paperless-mistral-ocr).
