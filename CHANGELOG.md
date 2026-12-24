# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `ocr-plugin/`: a Paperless parser plugin for Mistral OCR with a Tesseract fallback.
- Document date and storage path, and the custom field kinds `longtext` and `url`.
- Optional custom fields and fields of document types that are recognised late.
- German and English month names and two-digit years in dates.
- A separate weekly job that fills document-link fields, and the `links` command.

### Removed

- Mistral OCR, its page budget and the `reconcile` command. The plugin in
  `ocr-plugin/` replaces them.
- Catalog consolidation, its page, aliases and the `consolidate` and `undo` commands.
- `stagingMode: document` and the duplicate `/actions/*` routes.

### Changed

- 1.0.0 configuration keys for removed features are ignored with a warning for
  one release. See the upgrade notes in `docs/user/operation.md`.
- A document type already set in Paperless is used instead of being classified again.
- A new run replaces values that an earlier run left for review.
- The example configuration uses `gpt-6.1-terra`.
- `calibrate` reports its Jev usage in the command output.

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
