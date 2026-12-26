# Askbase: technical specification (latest verified state)

Prototype, published at https://askbase.banaei.dev (production mode with `DEMO_MODE=true`: published owner, admin and operator accounts, periodic re-seed in `src/demo.ts`, team changes blocked, uploads capped, no outbound integrations, sign-up off). Node 22.18+, TypeScript run natively (type stripping), SQLite (`node:sqlite`, FTS5), no framework, no bundler, no front-end dependencies. Runtime dependencies: `unpdf` (PDF text), `fflate` (DOCX zip).

## Layout
```
src/rag/        parse, chunk, embed, store (ingest/delete/reindex, vector cache), search, answer, guard, browse
src/llm/        provider interface, demo (extractive), openai, anthropic, chain (fallback), prompts
src/chat/       conversation service: turns, handoff, leads, feedback, operator actions
src/channels/   visitor (shared routes), widget, telegram (bot, initData validation, Mini App API)
src/automation/ outbox: signed n8n delivery, retry/backoff, local adapter, callbacks
src/admin/      admin REST API
migrations/     SQL migrations applied at start (schema_migrations table)
scripts/        sample document generator
web/            site (marketing, onboarding), app (console), widget, miniapp, demo, shared (design system, ui.js)
n8n/            importable workflows; sample-kb/ demo documents; tests/ node:test suites
```

## Request flow
Question, sanitize (length, control chars, delimiter neutralization), retrieval (tenant and access filtered, hybrid vector + BM25 fused by RRF, then ranked by IDF-weighted term coverage), relevance gate (coverage >= `minCoverage`), context build (numbered `<source>` blocks, token budget), provider chain with streaming, citation validation, response. No relevant passage: no model call, explicit "I don't know" plus handoff offer.

- Citations are never taken from model text. `[n]` markers are checked against the numbered sources; unknown markers are dropped, links not present in sources are replaced, and an answer with no valid citation is replaced by the uncertainty reply. Citation metadata (title, heading path, PDF page, snippet) comes from the stored chunk.
- Chunking is structure-aware: headings (Markdown, DOCX styles, HTML) form a heading path; PDF pages give page numbers; paragraphs are packed to ~700 chars with 120 chars overlap inside a section.
- Updates are atomic: new chunks replace old ones in one transaction; a failed update keeps the old version live and reports the error. New-file failures are stored as `failed` with a reason.

## Data model (migrations/001_init.sql)
tenants, users, sessions, documents (+blobs), chunks (+`chunks_fts`), conversations, messages (citations, tokens, latency, feedback), leads, escalations, usage_events, audit_log, outbox, local_records, telegram_links. Every row carries `tenant_id`; all queries filter by it.

## Access control
Roles: owner > admin > operator (operators: conversations, escalations, leads, read-only knowledge, staff-clearance chat). Documents are `public`, `staff` or `private`; a conversation has a clearance (widget/Mini App public; Telegram/Mini App staff after `/link`; console chat staff for operators, private for admins). The filter is applied before ranking and the vector cache is invalidated on any index or access change.

## Security
scrypt password hashing; sessions are random tokens stored hashed, HttpOnly SameSite=Lax cookies; CSRF via required `X-Requested-With` plus same-origin check; rate limits (sign-in, signup, conversations, messages, leads, admin, callbacks); upload validation (extension allow-list, size cap, magic bytes, zip size filter, page cap, no execution); widget runs in an isolated iframe with per-workspace `frame-ancestors` and origin checks; signed expiring visitor tokens; Telegram Mini App `initData` HMAC validation (bot-token derived key, 1 hour freshness) and webhook secret header; n8n requests/callbacks HMAC-signed with 5 minute window; prompt-injection defenses (instruction-like chunks flagged and withheld, delimiter neutralization, fixed rules, output validation); audit log; hard-delete of documents and conversations; person erasure. Secrets only in env; no endpoint returns them (tested).

## Honest-integration rule
Outbox statuses: `delivered` (n8n accepted), `recorded_local` (stored here only), `failed`/`dead`. The local adapter writes clearly labelled local records and the UI states what did not happen.

## Status
Verified by `npm test` (retrieval accuracy, citation correctness, authorization and tenant isolation, upload validation, widget/Mini App/Telegram flows with fake Telegram API, automation with fake n8n, backoff, signatures) and `npm run typecheck`.

Known limits and gaps:
- Single process, in-memory rate limiting and vector cache; brute-force cosine search (fine to tens of thousands of chunks).
- Local embedder is lexical (small synonym map); the demo adapter is extractive. Neither matches a neural embedder plus LLM.
- OpenAI/Anthropic adapters, OpenAI embeddings, real Telegram and n8n workflows are not exercised against live services.
- One Telegram bot and one n8n connection per deployment (bound to `DEMO_TENANT`); per-tenant bot tokens would need encrypted secret storage.
- English only; no OCR for scanned PDFs; no password reset flow; no email delivery.
