# Setup and external requirements

Nothing here is needed to explore the demo. Each section lists what a real deployment requires. Secrets live only in environment variables (never in the database, repository or browser).

## 1. Run locally
`npm install && npm run seed && npm start`. Data is stored in `./data/askbase.db` (SQLite, WAL). Delete the folder to start over.

## 2. Model providers
Askbase runs a provider chain per workspace (AI configuration page). Providers: `demo` (built-in deterministic extractive adapter, always available), `openai` (any OpenAI-compatible endpoint), `anthropic`.

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_CHAT_MODEL`, `OPENAI_EMBED_MODEL` | OpenAI, Azure, OpenRouter, Ollama, vLLM |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Anthropic Messages API |

Add the provider to the chain in the console. If one fails the next answers. Embeddings default to a local hashed-feature model (offline, lexical only). Switch to OpenAI-compatible embeddings in AI configuration for semantic search, then use "Re-index all" (search finds nothing until chunks are re-embedded with the active model).

The OpenAI and Anthropic adapters and the OpenAI embedder are implemented against the public APIs but have **not been run against the live services** in this repository (no keys were used). Provider fallback and the adapter plumbing are covered with fake endpoints.

## 3. Telegram
1. Create a bot with @BotFather, copy the token.
2. Set `TELEGRAM_BOT_TOKEN`. Pick a mode:
   - `TELEGRAM_MODE=polling` (default): no public URL needed.
   - `TELEGRAM_MODE=webhook`: set `TELEGRAM_WEBHOOK_SECRET` (random string), then register `https://<host>/api/telegram/webhook` with Bot API `setWebhook` passing the same value as `secret_token`.
3. One bot serves one workspace: the one whose slug equals `DEMO_TENANT`.
4. Mini App: in BotFather use `/setmenubutton` (or `/newapp`) with `https://<host>/miniapp/` (HTTPS is mandatory in Telegram).
5. Employees unlock staff-only documents with `/link CODE` (code generated in Channels, valid 15 minutes).

The bot never sends proactive messages. It replies to users who write to it and delivers operator replies in conversations that started on Telegram. The bot and Mini App have been tested with a faked Telegram API only.

## 4. n8n
1. Start n8n (`docker compose --profile n8n up n8n`, or your own instance).
2. Import the files in `n8n/`, attach your own credentials to the nodes named "(configure)" (HubSpot, Google Sheets, Slack), set the error workflow of the other two to the error handler, activate them.
3. Set `N8N_SHARED_SECRET` in both Askbase and n8n (`ASKBASE_SHARED_SECRET`). Set `N8N_WEBHOOK_URL` to the webhook base ending in `/` (for example `http://n8n:5678/webhook/`) so events reach `askbase-lead` and `askbase-escalation`, or to a full URL to receive every event.
4. Console, Integrations, "Send a test event".

Requests are signed `HMAC-SHA256(secret, "<timestamp>.<body>")` (headers `x-askbase-timestamp`, `x-askbase-signature`). The workflows verify it. Failures: if a workflow step fails the webhook answers with an error, Askbase retries (1 min, 5 min, 30 min, 2 h, 12 h), then marks the event failed permanently; admins can retry from the console. Without n8n, events are marked "recorded locally only" and nothing is claimed about CRM or Sheets.

The workflow JSON files are hand-written and **not yet imported into a running n8n**; node versions and credential names may need adjusting on import.

## 5. Deploy to its own subdomain
- A host with Docker and a reverse proxy providing HTTPS for e.g. `ask.example.com` (Caddy or nginx), forwarding to `127.0.0.1:8790`.
- `cp .env.example .env`, then set `NODE_ENV=production`, `PUBLIC_URL=https://ask.example.com`, `APP_SECRET` (32+ random chars, required), `TRUST_PROXY=true`, `ALLOW_SIGNUP=false` unless you want open sign-up, and keep `PUBLIC_DEMO_ADMIN` off.
- `docker compose up -d --build`. Create the first workspace with `SEED_DEMO=true npm run seed` (demo data) or open `/onboarding.html` with `ALLOW_SIGNUP=true` temporarily.
- Back up the `askbase-data` volume (SQLite). Single process by design: the rate limiters and polling loop are in memory.

## 6. Privacy notes
Uploaded documents and chats stay in the local database. With a model provider configured, retrieved passages and questions are sent to that provider; choose one that fits your data policy. Erasure: Leads page, "Erase a person's data". Data already sent to n8n, a CRM or a sheet must be erased there too.
