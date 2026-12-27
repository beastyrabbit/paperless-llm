# Paperless Local LLM

Single-package TypeScript ESM application on Node 22/24 LTS. Hono serves JSX pages
and form/htmx actions; better-sqlite3 stores the durable pipeline journal.

Project context: https://memex.eland-vega.ts.net/pages/projects/paperless-local-llm.md

## Commands

- `pnpm install --frozen-lockfile`
- `pnpm dev` starts the one-process application on port 3765.
- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`
- `node --experimental-strip-types --test scripts/release/*.test.mts`
- `pnpm check:ref-artifacts`
- `pnpm precommit` runs the local hook checks.

## Constraints

- Keep configuration and schemas in TypeScript and GitOps YAML. Secrets come only
  from environment variables. Never log provider bodies or raw credentials.
- Tests mock HTTP and providers. Never call a live AI provider from a test.
- Mistral is the only OCR. Never add Tesseract or another fallback, not even for a
  failure. A document that cannot be read waits and is tried again.
- Everything runs without a person. Never add a step that waits for a decision. The
  stronger model decides about new types and senders.
- New documents start by themselves only after a person has turned on "Automatik" in the
  interface. Until then nothing may be sent to a provider that nobody asked for.
- This service performs no OCR itself. It reads the text Paperless stores. `ocr-plugin/` is a
  separate Python package that runs inside Paperless, under GPL-3.0-or-later. Test it
  with `ocr-plugin/run-tests.sh` (needs Docker). Never call Mistral from a test.
- Mutate Paperless tags only through bulk modify_tags deltas.
- Preserve what a person changed after the service, and unrelated custom fields. Verify remote writes.
- Run smoke checks during implementation; full verification follows completion.
- Use pnpm commands for dependency changes. Preserve release-script tests.
- No Effect, Next.js, TinyBase, Qdrant, Pi runtime, or heavy ORM.
