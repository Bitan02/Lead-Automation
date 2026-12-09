# [PRODUCT_NAME] — reply to every lead in under a minute

A multi-tenant SaaS that answers new leads by SMS, WhatsApp or email within 60 seconds, qualifies them
with the owner's questions, books them into the owner's calendar, and writes everything back to the CRM.

**Status:** Phase 1 (foundation) complete. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the
plan and [docs/adr](docs/adr/README.md) for decisions.

## Stack

pnpm + Turborepo · Next.js 16 (web) · Fastify 5 (api) · BullMQ (worker) · Postgres 18 + Drizzle with
row-level security · Redis · Better Auth (organizations, roles) · OpenTelemetry · Vitest + Testcontainers.
Every external provider has a mock adapter, so everything runs locally with zero API keys.

## Quick start

See [docs/RUNBOOK.md](docs/RUNBOOK.md#local-development).

## Layout

```
apps/web       dashboard (Next.js)
apps/api       REST API, auth, webhooks (Fastify)
apps/worker    background jobs (BullMQ)
packages/db    schema, migrations, RLS, seed, withTenant()
packages/auth  roles/permissions + Better Auth factory
packages/queue  queue names, job payloads, typed producer
packages/agent  LLM adapters, state machine, tools, prompt, guardrails, runner, simulator, evals
packages/integrations  provider adapters (mock, Twilio, Resend), signatures, normalizers
packages/shared env config, logger, encryption, domain constants
packages/observability  OpenTelemetry helpers
infra/         Docker Compose
docs/          architecture, ADRs, runbook, prompt history
```
