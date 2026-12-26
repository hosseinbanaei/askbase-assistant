# Askbase

[![CI](https://github.com/hosseinbanaei/askbase-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/hosseinbanaei/askbase-assistant/actions/workflows/ci.yml)

AI knowledge assistant and business automation prototype. Upload documents, get source-cited answers on a website widget, a Telegram bot and a Telegram Mini App, capture leads, hand over to humans, and push events to n8n. Everything works offline in demo mode; no API key or account is required.

Status: prototype. Fictional demo business: Fjordline Outdoor.

## Live demo

https://askbase.banaei.dev (answers come from the built-in demo adapter). The console at https://askbase.banaei.dev/app/ is open to everyone with these shared accounts, all with the password `askbase-demo`:

| Role | Email |
|---|---|
| Owner | `owner@fjordline.example` |
| Admin | `admin@fjordline.example` |
| Operator | `operator@fjordline.example` |

The demo data is re-seeded every few hours; do not upload anything private.

## Screenshots

![Console overview](docs/screenshots/overview.webp)

![Knowledge base](docs/screenshots/knowledge.webp)

![Answer with cited sources](docs/screenshots/answer.webp)

## Features

- Answers from uploaded documents (PDF, DOCX, Markdown, HTML, text) with citations checked against the retrieved passages; says it does not know when nothing relevant is found
- Website widget, Telegram bot and Telegram Mini App
- Lead capture and handover to a human operator
- Owner, admin and operator roles; public, staff and private documents; audit log
- Signed n8n automation events with retry, or local records when n8n is not connected
- OpenAI and Anthropic adapters (not exercised against the live services)

## Stack

TypeScript run natively by Node.js (no framework, no bundler, no front-end dependencies), SQLite with FTS5 (`node:sqlite`), `unpdf` for PDF text and `fflate` for DOCX.

## Quick start

Requires Node 22.18+ (uses the built-in `node:sqlite` and TypeScript type stripping). No build step.

```sh
npm install
npm run seed      # demo workspace: 10 documents, sample conversations and leads
npm start         # http://localhost:8790
npm test          # test suite
npm run typecheck
```

| URL | What |
|---|---|
| `/` | Marketing site with a live chat demo |
| `/demo/` | Fictional shop embedding the widget with one script tag |
| `/app/` | Admin console (use "Open the demo workspace", or sign in as `owner@fjordline.example` / `admin@...` / `operator@...`, password `askbase-demo`) |
| `/miniapp/` | Telegram Mini App (local preview mode outside Telegram) |
| `/onboarding.html` | Create a workspace |

Demo logins and the one-click demo entry exist only when `NODE_ENV` is not `production` (see `PUBLIC_DEMO_ADMIN`), or with `DEMO_MODE=true`: a public demo that lists its accounts on the sign-in screen, re-seeds itself every few hours, blocks team changes, caps uploads at 512 KB and makes no outbound calls.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): living technical specification (design, data model, security, status, known limits).
- [docs/SETUP.md](docs/SETUP.md): credentials, model providers, Telegram, n8n, deployment to a subdomain.
- [.env.example](.env.example): every environment variable.
