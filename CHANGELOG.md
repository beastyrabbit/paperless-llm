# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `ocr-plugin/`: a Paperless parser plugin for Mistral OCR. It is the only text
  recognition. A document Mistral cannot read waits and is tried again every hour.
- All custom fields in Paperless are filled without configuration. `fields` holds
  optional descriptions, restrictions and exceptions.
- Document date and storage path, and the custom field kinds `longtext` and `url`.
- A fuzzy search tool with which the language model finds the sender.
- `checkModel`: a stronger model that decides about new types and senders, corrections
  and doubtful values.
- Old documents are read again by Mistral and processed one by one, in groups or all.
- `PAPERLESS_MISTRAL_ON_REQUEST`: the plugin reads new documents only when asked to.
- An image of Paperless-ngx with the plugin for every release.
- `owner.names`, so that the recipient is never taken for the sender.
- A separate weekly job that fills document-link fields, and the `links` command.

### Removed

- The manual review. Missing types and senders are created automatically.
- Mistral OCR, its page budget and the `reconcile` command. The plugin in
  `ocr-plugin/` replaces them.
- Catalog consolidation, its page, aliases and the `consolidate` and `undo` commands.
- `stagingMode: document`, `documentTypes`, `polling.maxAttempts` and the duplicate
  `/actions/*` routes.
- The privacy and legal notice pages.

### Changed

- The interface is new, dark and German. It shows the workflow as a line with five stops,
  where every document is on it, and what each step found.
- New documents are processed without a tag, once "Automatik" is turned on. It is off after the
  installation, so that single documents can be tried first.
- Gemini Decision 2 replaces Jev. `decision` and `DECISION_API_KEY` replace `jev` and
  `JEV_API_KEY`.
- Wrong values from before the first run are corrected. Later edits by a person stay.
- Outages of a service never fail a document. It waits until the service is back.
- 1.0.0 configuration keys for removed features are ignored with a warning for
  one release. See the upgrade notes in `docs/user/operation.md`.
- `calibrate` reports its token usage in the command output.

## [0.1.0] - 2025-01-06

### Added

- **OCR Processing**: Mistral AI integration for high-quality text recognition
- **Automatic Metadata Extraction**: LLM-powered title, correspondent, and tag assignment
- **Confirmation Loop**: Large model analysis → small model verification → retry or user queue
- **Vector Search**: Similar document context via Qdrant for improved accuracy
- **Tag-based Workflow**: Independent processing steps with state tracking
- **Live Streaming**: Real-time LLM responses in the frontend
- **Multi-language Support**: English and German UI with next-intl
- **Auto-processing Worker**: Background processing of pending documents
- **Manual Review Queue**: UI for reviewing and correcting LLM suggestions
- **Prompt Templates**: Customizable markdown prompts for each processing step
- **Docker Support**: Full Docker Compose setup with Qdrant included
- **Pre-commit Hooks**: Code quality enforcement with ruff, mypy, eslint, gitleaks

### Technical Stack

- Frontend: Next.js 16, React 19, TailwindCSS 4, shadcn/ui
- Backend: FastAPI, LangGraph, LangChain
- External: Paperless-ngx, Ollama, Mistral AI, Qdrant
