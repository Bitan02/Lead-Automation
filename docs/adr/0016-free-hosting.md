# ADR-0016: Free hosting

- Status: Accepted
- Date: 2026-12-10 (proposed 2026-12-09)

## Context

The owner wants free hosting for now and chose managed services over running a VM. The product's
promise is a reply within 60 seconds, which rules out hosts that sleep. The workload is never idle:
the outbox relay polls Postgres every 5 s, the scheduler sweeps every minute, and BullMQ workers
block on Redis. Free tiers were compared on 2026-12-09 (terms change often; recheck before signup):

| Option                    | Problem for this app                                                             |
| ------------------------- | -------------------------------------------------------------------------------- |
| Render free web service   | Sleeps after 15 min idle; its free Key Value is 25 MB and not persisted          |
| Neon free Postgres        | 100 compute-hours/month and scale-to-zero; constant polling keeps compute awake  |
| Upstash free Redis        | 500K commands/month; BullMQ's blocking and polling use that up in days           |
| Koyeb free                | Reported withdrawn for new users (Feb 2026)                                      |
| Northflank Sandbox (free) | 2 services + 1 addon, always on. May ask for a card to verify. Small CPU and RAM |
| Vercel Hobby              | Fine for the Next.js web app (non-commercial use only under its terms)           |

## Decision

- **Web:** Vercel Hobby, project root `apps/web` (`apps/web/vercel.json`). Next.js rewrites
  `/v1/*` and `/api/auth/*` to the API, so the browser only ever talks to the Vercel domain:
  cookies stay first-party and CORS is not needed.
- **API + worker:** one container from the repo `Dockerfile` (`apps/server`, which calls
  `startWorker()` then `startApi()` in one Node process) as Northflank service 1.
- **Redis:** the `redis:7.4-alpine` image as Northflank service 2, with
  `--maxmemory-policy noeviction --appendonly yes` and a volume if the plan allows one.
- **Postgres:** the Northflank PostgreSQL addon. It must be **Postgres 18** (ADR-0013 uses the
  built-in `uuidv7()`); check the version offered before creating it.
- Migrations run at container start (`RUN_MIGRATIONS=true`). There is one replica, so there is no
  migration race.

## Consequences

- One small always-on container handles API requests and AI turns. At this size it is enough for a
  demo or a few small tenants. The k6 run in ARCHITECTURE §17 gives the local reference numbers.
  When it is not enough, run `apps/api` and `apps/worker` as separate services (the code already
  supports this) on a paid plan.
- Long-lived SSE through Vercel's rewrite proxy may be cut. The web client reconnects with backoff
  and re-fetches what it shows after each reconnect, so a dropped stream costs freshness, not data.
- The outbox relay uses `LISTEN`, which needs a direct (non-pooled) Postgres connection. The addon's
  normal connection string is direct.
- Vercel Hobby is for non-commercial use. Paying customers need Vercel Pro or self-hosting the web
  app in the same container host.
- The free plans have no backups or SLA worth relying on. Take `pg_dump` backups (RUNBOOK) before
  putting real leads on it.
