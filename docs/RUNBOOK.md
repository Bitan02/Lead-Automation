# Runbook

## Local development

Prerequisites: Node 24+, Docker Desktop (running), and pnpm through corepack.

```powershell
corepack enable          # needs an admin terminal on Windows; or: npm i -g pnpm@10
pnpm install
Copy-Item .env.example .env   # then set BETTER_AUTH_SECRET and ENCRYPTION_KEYS (see comments)
pnpm infra:up            # Postgres 18, Redis, Mailpit
pnpm db:migrate
pnpm db:seed             # demo tenant "Acme Realty"
pnpm dev                 # web :3000, api :4000, worker metrics :4100
```

If `corepack enable` fails with EPERM, either run it from an admin terminal or prefix every command
with `corepack` (for example `corepack pnpm install`).

| Service                                      | URL                                     |
| -------------------------------------------- | --------------------------------------- |
| Dashboard                                    | http://localhost:3000                   |
| API + OpenAPI docs                           | http://localhost:4000/docs              |
| Worker health / metrics                      | http://localhost:4100/healthz, /metrics |
| Mailpit (sign-in links, invites)             | http://localhost:58025                  |
| Postgres                                     | localhost:55432 (db `leads`)            |
| Redis                                        | localhost:56379                         |
| Jaeger (optional, `--profile observability`) | http://localhost:16686                  |

Ports are deliberately non-default so the stack can run beside other projects.

**Demo login (local only):** `owner@acme-realty.test` / `acme-demo-password`
(override with `SEED_OWNER_PASSWORD` before seeding).

## Tests

```powershell
pnpm test               # unit tests
pnpm test:integration   # Postgres + Redis in throwaway containers (Docker must be running)
pnpm lint
pnpm typecheck
```

## Database roles

| Role         | Used by                                                     | Row-level security                    |
| ------------ | ----------------------------------------------------------- | ------------------------------------- |
| `migrator`   | migrations, seed                                            | owner of all tables (RLS not applied) |
| `app_user`   | api, worker (tenant work)                                   | only rows of `current_org_id()`       |
| `app_system` | Better Auth, inbound routing, outbox relay, scheduler sweep | explicit permissive policy            |

Local roles are created by `packages/db/sql/00-roles.sql` with dev passwords. **In production**, run
that file as an admin with strong passwords instead, then
`ALTER DATABASE <db> OWNER TO migrator;` and `GRANT CONNECT ON DATABASE <db> TO app_user, app_system;`.

### Adding a table

1. Add it to `packages/db/src/schema/*` with `organization_id` and `...tenantPolicies(...)`.
2. `pnpm db:generate`, review the SQL, `pnpm db:migrate`.
3. Add a row for it in `packages/db/src/__tests__/fixtures.ts`. The RLS suite fails until you do.

## Encryption keys

Integration secrets use envelope encryption (`packages/shared/src/crypto.ts`). Master keys come from
`ENCRYPTION_KEYS` (`version:base64key`, comma separated) and `ENCRYPTION_ACTIVE_KEY_VERSION`.

Rotation: add the new key (`1:old,2:new`), set the active version to 2, deploy, run the re-wrap job
(Phase 7 adds `pnpm keys:rewrap`), then remove the old key.

## Troubleshooting

| Symptom                                   | Fix                                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `port is already allocated` on `infra:up` | Another stack uses the port; set `PG_PORT`/`REDIS_PORT` and update `.env`.             |
| Integration tests hang at start           | Docker Desktop is not running.                                                         |
| `/readyz` returns 503                     | Check `checks` in the body: database or Redis is unreachable.                          |
| App sees no data at all                   | A query ran outside `withTenant()`; with RLS that returns zero rows by design.         |
| User lands on "Choose a workspace"        | The session has no active organization (e.g. after trying a foreign org id). Pick one. |

## Operations added in later phases

Dead-letter replay (Phase 2), webhook event log (Phase 2), budget caps (Phase 3), deployment (Phase 7).
