# paperless-ocr-mistral

A parser plugin for [Paperless-ngx](https://github.com/paperless-ngx/paperless-ngx)
that reads scans with [Mistral OCR](https://docs.mistral.ai/studio/document-processing/basic_ocr).
Tesseract takes over when Mistral gives no usable result.

Tested against Paperless-ngx 3.6.3. The parser plugin interface exists since 3.1.

## What it does

- PDFs that already contain text stay local. Scans and images go to Mistral.
  With `PAPERLESS_OCR_MODE` set to `force` or `redo`, every PDF goes to Mistral.
  With `off`, the plugin steps aside.
- Pages are straightened first if `PAPERLESS_OCR_DESKEW` or
  `PAPERLESS_OCR_ROTATE_PAGES` is on. If a document has more
  pages than `PAPERLESS_OCR_PAGES` allows, only images of the allowed pages are sent.
- The archive file keeps the page images. Only an invisible text layer is added.
  Deskewing redraws a page, as it does in Paperless itself.
- Tables stay in the document text as Markdown tables.

Supported files: PDF, PNG, JPEG, TIFF, BMP, GIF, WebP and HEIC.

**Scans leave your server.** The plugin declares itself as a remote service, so
Paperless skips it wherever remote processing is not wanted.

## Install

Build an image that contains the plugin:

```sh
cd ocr-plugin
docker build --build-arg PAPERLESS_VERSION=3.6.3 -t paperless-ngx-mistral:3.6.3 .
```

The build fails if the plugin cannot be loaded by that Paperless version. After
the start, the log shows `Loaded third-party parser 'Mistral OCR'` as soon as the
first document is processed.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAPERLESS_MISTRAL_API_KEY` | none | Without a key the plugin steps aside. |
| `PAPERLESS_MISTRAL_FALLBACK` | `tesseract` | `abort` makes processing fail instead. |
| `PAPERLESS_MISTRAL_PAGES_PER_DAY` | `100` | Pages per UTC day. `0` sends nothing. |
| `PAPERLESS_MISTRAL_TIMEOUT` | `300` | Seconds a single network operation may take. |
| `PAPERLESS_MISTRAL_MODEL` | `mistral-ocr-latest` | Text positions need OCR 4 or newer. |
| `PAPERLESS_MISTRAL_ENDPOINT` | `https://api.mistral.ai` | For a self-hosted service. |
| `PAPERLESS_MISTRAL_LEDGER` | `mistral-ocr.sqlite3` in `PAPERLESS_DATA_DIR` | Page ledger. |

An unusable value disables the plugin and is reported in the log.

## When Mistral fails

Tesseract is used if Mistral cannot be reached, rejects the request, times out,
leaves out a page, finds no text, or if the document does not fit into the page
budget. If Tesseract finds no text either, processing fails visibly. When you
reprocess a document, its existing text then stays as it is.

Only requests that certainly were not processed are repeated: failed connections
and HTTP 429, up to three times. A timeout or a server error is not repeated,
because the pages may already be charged. Those pages count towards the budget.

If only the archive file cannot be built, Mistral's text is kept and Tesseract
builds the archive.

## Which documents did not use Mistral?

```sh
docker exec <container> paperless-ocr-mistral
```

This prints the pages counted today and the original's checksum for every document
whose latest run fell back. The ledger holds checksums, page counts and reasons. It
holds no names, no contents and no keys.

To read those documents with Mistral later, use "Reprocess" in Paperless. That
replaces the text and the archive file.

## Choosing single documents

Paperless 3.6.3 offers "remote OCR only for selected documents" in its interface
only with its built-in Azure engine. With `PAPERLESS_REMOTE_OCR_MODE=workflow_only`
you can still request it per document through the API: `remote_ocr: true` when
reprocessing.

## Development

Run these in `ocr-plugin/`. `./run-tests.sh` builds the image and runs the tests in it without network access.
No test calls Mistral. Lint with `uvx ruff check . && uvx ruff format --check .`.

## License

GPL-3.0-or-later, like Paperless-ngx, whose code the plugin uses. The rest of this
repository is MIT-licensed. The approach was informed by
[jensfr1/paperless-mistral-ocr](https://github.com/jensfr1/paperless-mistral-ocr).
