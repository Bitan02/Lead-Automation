# Lead Automation: reply to every lead in under a minute

A multi-tenant SaaS for small businesses (the demo is a real estate agency). When a lead fills in a
form or sends a text, WhatsApp message or email, an AI assistant replies within seconds, asks the
owner's qualifying questions, books a call into the owner's calendar, sends reminders and
follow-ups, writes everything to the CRM, and hands the conversation to a person when it should.

![Inbox with a live conversation and the AI's reasoning for each turn](docs/screenshots/inbox.png)

## What it does

- **Answers in seconds, on every channel:** SMS and WhatsApp (Twilio), email (Resend), web forms
  and lead webhooks (Zapier, Meta Lead Ads). Opt-outs (STOP) and quiet hours are respected.
- **Qualifies with the owner's questions:** answers are saved as typed fields. Disqualifying rules
  (for example, budget under $100k) are enforced in code, not left to the model.
- **Books real times:** availability from Google Calendar or Cal.com across time zones. It books
  only a time the lead was shown and picked, then sends reminders.
- **Knows when to step back:** legal questions, anger, anything the knowledge base doesn't cover,
  or "can I talk to a person" goes to staff with an alert. Staff can take over any conversation.
- **Shows its work:** for every AI turn, the inbox shows the trigger, stage change, confidence,
  model, time and each tool call with its input and output.
- **Owner-configurable, no code:** questions, booking rules, knowledge base, follow-up sequences,
  tone, and a test chat. Includes an onboarding wizard.
- **CRM sync:** HubSpot contacts, deals, notes and meetings.

## Measured results

All numbers were measured on this code on 2026-12-10, on one laptop. Details and method:
[docs/PROMPTS.md](docs/PROMPTS.md) for evals,
[ARCHITECTURE §17](docs/ARCHITECTURE.md#17-implementation-notes-phase-7) for the load test.

| What                                              | Result                                                                                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eval suite: 42 scripted conversations, real model | **39/42 passed, 0 safety violations** on Gemini 3.5 Flash-Lite (free tier). All booking, knowledge, handoff and safety scenarios passed                              |
| Eval suite on Groq (free tier)                    | Qwen 3.8 27B: 13 of 23 graded scenarios passed, 0 safety violations, before Groq's daily token cap stopped the run. gpt-oss-120b couldn't run (malformed tool calls) |
| Eval suite, mock model (runs in CI)               | 42/42                                                                                                                                                                |
| Reply time with a real model, live app            | Usually 6-12 s from the lead's message to the reply sent; 1.9 model calls per turn. Gemini's free tier had occasional 30-40 s spikes                                 |
| Load: 100 leads text at the same instant          | All 100 answered within 60 s with a simulated 1.5 s model (p50 18 s, p95 27 s) and with a simulated 3 s model (p95 51 s). Webhook p95 under 0.25 s                   |
| Tests                                             | 150 unit, 197 integration (against real Postgres in Docker) and 5 Playwright end-to-end tests, all passing                                                           |
| Production image                                  | 445 MB, one container for the API and worker; migrates at boot, shuts down cleanly                                                                                   |

Honest limits:

- The load test used a simulated model and local Docker, not the free host.
- Rubric (tone) checks in the evals need a grader model and weren't graded.
- Gemini's free tier allows about 20 requests a day on its Flash models and about 10 a minute on
  Flash-Lite: enough for a demo, not for real traffic.
- The screenshots use generated sample data (`pnpm db:seed:demo`), not real leads.

## Architecture

```mermaid
flowchart LR
  Lead((Lead)) -->|SMS · WhatsApp · email · form| WH
  subgraph API["apps/api (Fastify)"]
    WH["Webhooks<br/>verify → store → enqueue → 200"]
    REST["REST + SSE<br/>dashboard, auth"]
  end
  subgraph Worker["apps/worker (BullMQ)"]
    AG["Agent turn<br/>LLM + tools + guardrails"]
    OUT["Outbox → send"]
    JOBS["Calendar · CRM ·<br/>reminders · follow-ups"]
  end
  WH --> PG[("Postgres<br/>row-level security")]
  WH --> RD[("Redis<br/>queues")]
  RD --> AG & OUT & JOBS
  AG --> PG
  AG <--> LLM["LLM<br/>Gemini · Groq · OpenRouter · Mistral"]
  OUT -->|Twilio · Resend| Lead
  JOBS <--> EXT["Google Calendar · Cal.com · HubSpot"]
  Web["apps/web (Next.js)"] --> REST --> PG
```

Design choices worth reading about (all in [docs/adr](docs/adr/README.md)):

- **The model proposes, code decides.** The LLM can only call typed tools. Every state change,
  booking and disqualification is checked against the tenant's rules, and every reply passes
  guardrails before it's sent (no invented prices or times, no prompt leaks, channel length
  limits). See the [agent design](docs/ARCHITECTURE.md#6-agent-design).
- **Tenant isolation in the database**, with Postgres row-level security under every query
  ([ADR-0004](docs/adr/0004-tenant-isolation-rls-plus-withtenant.md)).
- **One agent turn at a time per conversation** (advisory lock), in one transaction
  ([ADR-0006](docs/adr/0006-per-conversation-serialization-with-a-postgres-advisory-lock.md),
  [ADR-0019](docs/adr/0019-one-database-transaction-per-agent-turn.md)).
- **Transactional outbox**, so a reply is sent if and only if the turn committed, and a send with
  an unknown outcome is reconciled, never blindly retried
  ([ADR-0007](docs/adr/0007-transactional-outbox-in-postgres.md),
  [ADR-0018](docs/adr/0018-unknown-send-outcomes-are-reconciled-not-retried.md)).
- **A mock for every provider**, so the whole product runs locally and in CI with no accounts
  ([ADR-0015](docs/adr/0015-mock-adapters-for-every-provider.md)).
- **Evals as a release gate:** 42 scripted conversations with checks on fields, tools, stages and
  reply text, run against any model.

## Try it

Needs Node 24+, Docker Desktop and pnpm (through corepack). No API keys needed.

```powershell
pnpm install
Copy-Item .env.example .env   # set BETTER_AUTH_SECRET and ENCRYPTION_KEYS (see the comments)
pnpm infra:up
pnpm db:migrate
pnpm db:seed
pnpm db:seed:demo             # optional sample history for the dashboard
pnpm dev
```

Open http://localhost:3000 and sign in as `owner@acme-realty.test` / `acme-demo-password` (local
demo only). The [demo script](docs/DEMO.md) walks through it in about five minutes, including
texting in as a new lead.

## Screenshots

| Analytics                                    | Leads                                |
| -------------------------------------------- | ------------------------------------ |
| ![Analytics](docs/screenshots/analytics.png) | ![Leads](docs/screenshots/leads.png) |
| **Qualification settings**                   | **Inbox**                            |
| ![Settings](docs/screenshots/settings.png)   | ![Inbox](docs/screenshots/inbox.png) |

Regenerate them with `pnpm --filter @repo/e2e screenshots` against a running stack.

## Stack

pnpm + Turborepo · TypeScript · Next.js 16 + Tailwind (web) · Fastify 5 + OpenAPI (api) · BullMQ
(worker) · Postgres 18 + Drizzle · Redis · Better Auth (organizations, roles) · OpenTelemetry ·
Vitest + Testcontainers · Playwright · k6.

## Layout

```
apps/web               dashboard (Next.js)
apps/api               REST API, auth, webhooks, live inbox (Fastify)
apps/worker            background jobs (BullMQ)
apps/server            api + worker in one process, for the free-tier deploy
packages/agent         LLM adapters, state machine, tools, prompts, guardrails, runner, evals
packages/db            schema, migrations, row-level security, seed and sample data
packages/integrations  Twilio, Resend, Google Calendar, Cal.com, HubSpot, and their mocks
packages/auth          roles, permissions, Better Auth setup
packages/queue         queue names and typed job payloads
packages/shared        env config, logger, encryption, domain constants
packages/observability OpenTelemetry helpers
tools/e2e              Playwright tests and screenshot script
tools/load             k6 load test
docs/                  architecture, ADRs, runbook, prompt history, demo script
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md): data model, state machine, flows, agent design, notes from
  each phase.
- [Runbook](docs/RUNBOOK.md): local setup, connecting real providers, choosing a model, evals,
  deployment, load test, privacy requests.
- [Prompt history and eval scores](docs/PROMPTS.md).
- [Decision records](docs/adr/README.md).
- [Demo script](docs/DEMO.md).

## Status

Feature-complete for the planned scope and tested locally. **Not yet deployed:** the free-hosting
setup (Vercel for the dashboard, one container plus Postgres and Redis on Northflank) is described
in the [runbook](docs/RUNBOOK.md#deployment-free-hosting-adr-0016) and the image was tested
locally. Known gaps: the CSP still allows inline scripts, and a privacy erase doesn't reach the
CRM, calendar or provider logs.
