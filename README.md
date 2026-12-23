# QoqerRizz

A Telegram Business AI Wingman & Messaging Assistant built for habesha audence on **Cloudflare Workers**, **Durable Objects**, **Cloudflare Queues**, **Neon PostgreSQL (Drizzle ORM)**, **Gemini AI**, and a **React Telegram Mini App**.

---

## Architecture Overview

QoqerRizz uses a dual-bot architecture powered by a single Cloudflare Worker (`src/worker/index.ts`) and a React Mini App (`miniapp/`):

- **Config Bot (`Bot A`, `/webhooks/config-bot`)**: Owner-facing Telegram bot for onboarding, business connection verification, Wingman Brief / personality / boundary configuration, draft approvals, and notifications.
- **Business Bot (`Bot B`, `/webhooks/business-bot`)**: Telegram Business account integration that ingests incoming/outgoing messages and read receipts, classifies senders, debounces message bursts via `ChatBurstDO` (Cloudflare Durable Objects), generates AI reply drafts, and dispatches approved or `AUTO`-authorized replies.
- **Mini App (`miniapp/`, `/api/miniapp/*`)**: React + Vite Telegram WebApp served via Cloudflare Workers Static Assets (`dist/miniapp`), authenticated via Telegram `initData` and HMAC-signed session tokens.
- **Async Reliability**: Cloudflare Queues (`OUTBOX_RETRY_QUEUE` & `outbox-dlq`) and scheduled cron monitoring (`*/5 * * * *`) handle outbox retries, notification delivery, and stuck-state recovery.

---

## Tech Stack

- **Runtime**: Cloudflare Workers, Durable Objects (`ChatBurstDO`), Cloudflare Queues, Cron Triggers, Static Assets
- **Language**: TypeScript (strict)
- **Database**: Neon Serverless PostgreSQL + Drizzle ORM (`drizzle/`)
- **AI**: Google Gemini (`gemini-3.5-flash-lite` default, structured JSON output + repetition guard) with a `mock` provider for local/test runs
- **Telegram**: `grammy` + custom `TelegramFetchGateway`
- **Frontend**: React 19 + Vite (`miniapp/`)
- **Validation & Testing**: Zod, Vitest, `@testing-library/react`, `jsdom`

---

## Project Structure

```text
├── drizzle/                 # Drizzle SQL migrations & snapshots (0000..0012)
├── miniapp/                 # React Telegram Mini App (Vite)
│   └── src/
├── src/
│   ├── adapters/            # Gemini/Mock AI providers, DO burst scheduler, Telegram gateway
│   ├── application/         # Core services (burst handler, config bot, draft send, miniapp, etc.)
│   ├── config/              # Defaults and Zod-validated Worker environment parsing
│   ├── db/                  # Drizzle schema & repositories
│   ├── domain/              # Pure domain logic (burst policy, delivery state, urgency, etc.)
│   ├── durable-objects/     # ChatBurstDO for per-chat burst debouncing
│   ├── ports/               # Hexagonal port interfaces
│   ├── telegram/            # Telegram schemas, HTML helpers, error classifier
│   └── worker/              # Worker entrypoint, webhooks, Mini App API & auth
├── tests/                   # Unit, integration, DB, DO, and Mini App tests
├── .env.example             # Sample environment variables
├── drizzle.config.ts        # Drizzle Kit configuration
├── vite.config.ts           # Mini App Vite build config
├── vitest.config.ts         # Vitest test runner config
└── wrangler.toml            # Cloudflare Workers, DO, Queues, Assets, and Cron config
```

---

## Prerequisites

- **Node.js** (18+ recommended) and **npm**
- **Neon PostgreSQL** database (or compatible Postgres instance)
- **Cloudflare account** with Wrangler CLI (`npx wrangler`) for Worker/DO/Queue deployment
- **Telegram Bot Tokens** for Bot A (Config Bot) and Bot B (Business Bot)
- **Gemini API Key** (when `AI_PROVIDER=gemini`)

---

## Local Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   Copy `.env.example` to `.env` (for Drizzle/local tooling) and `.dev.vars` (for Wrangler local dev), and fill in your values:
   - `DATABASE_URL`
   - `CONFIG_BOT_TOKEN`, `CONFIG_BOT_WEBHOOK_SECRET`, `CONFIG_BOT_INFO_JSON`
   - `BUSINESS_BOT_TOKEN`, `BUSINESS_BOT_WEBHOOK_SECRET`, `BUSINESS_BOT_ID`, `BUSINESS_BOT_INFO_JSON`
   - `AI_PROVIDER` (`gemini` or `mock`), `GEMINI_API_KEY`, `GEMINI_MODEL`
   - Optional: `MINIAPP_SESSION_SECRET` (32+ chars), `MINIAPP_URL`

   > **Note:** In `production` (`APP_ENV=production`), `SYNTHETIC_DATA_ONLY` must be `false` and `AI_PROVIDER` cannot be `mock`.

3. **Run database migrations:**
   ```bash
   npm run db:migrate
   ```

4. **Build the Mini App:**
   ```bash
   npm run miniapp:build
   ```

---

## Available Scripts

| Command | Description |
| --- | --- |
| `npm run typecheck` | Typecheck both Worker (`tsconfig.json`) and Mini App (`tsconfig.miniapp.json`) |
| `npm test` | Run the full Vitest suite (`vitest run`) |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run miniapp:dev` | Start Vite dev server for the Mini App |
| `npm run miniapp:build` | Build Mini App static assets into `dist/miniapp` |
| `npm run miniapp:typecheck` | Typecheck only the Mini App |
| `npm run db:generate` | Generate Drizzle migrations from `src/db/schema.ts` |
| `npm run db:migrate` | Apply Drizzle migrations to `DATABASE_URL` |

---

## HTTP Endpoints

- `GET /healthz` — Basic liveness check
- `GET /readyz` — Database readiness check (`SELECT 1`)
- `POST /webhooks/config-bot` — Telegram webhook for Bot A (verified via `X-Telegram-Bot-Api-Secret-Token`)
- `POST /webhooks/business-bot` — Telegram webhook for Bot B (verified via `X-Telegram-Bot-Api-Secret-Token`)
- `ALL /api/miniapp/*` — Authenticated Mini App API routes
- `GET /*` — Serves the built Mini App SPA from `dist/miniapp` via Cloudflare Static Assets

---

## Deployment

1. Build the Mini App assets:
   ```bash
   npm run miniapp:build
   ```
2. Set required Wrangler secrets (e.g. `DATABASE_URL`, bot tokens, webhook secrets, `GEMINI_API_KEY`, `MINIAPP_SESSION_SECRET`).
3. Deploy via Wrangler:
   ```bash
   npx wrangler deploy
   ```
   Use `--env staging` for the staging environment defined in `wrangler.toml`.
