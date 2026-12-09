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
| Every Twilio webhook returns 401          | `PUBLIC_API_URL` differs from the URL configured in Twilio (scheme, host, path).       |
| Inbound message stored but `ignored`      | No `channel_addresses` row for the number/address it was sent to.                      |
| Outbound stuck in `queued`                | Worker not running, or the relay can't reach Postgres; check worker logs.              |

## Messaging pipeline

```
provider/form --> /webhooks/* (verify, store webhook_events, enqueue)
  --> ingest worker (lead, conversation, message, STOP/START/HELP)
  --> agent queue (Phase 3)  /  staff reply API
  --> outbox row (same transaction) --NOTIFY--> relay --> dispatch worker --> provider
  <-- delivery status webhooks update the message
```

### Try it locally (mock providers)

With `pnpm infra:up`, `pnpm db:migrate`, `pnpm db:seed` done and the api and worker running:

```bash
# A lead texts the demo number. Then text STOP from the same number to see the opt-out confirmation.
curl -X POST http://localhost:4000/webhooks/mock/inbound -H 'content-type: application/json' \
  -d '{"id":"try-1","channel":"sms","from":"+15125550123","to":"+15125550100","body":"Hi, still for sale?"}'

# A website form lead (public source, needs consent text to be texted)
curl -X POST http://localhost:4000/webhooks/leads/acme-realty-website-form -H 'content-type: application/json' \
  -d '{"name":"Ana Diaz","phone":"512-555-0140","message":"3 bed?","consent_text":"I agree to receive texts"}'
```

Conversations appear at `GET /v1/conversations` (signed in); what the mock provider "sent" is in
the `mock_messages` table. The agent answers about 3 s after the last message of a burst (mock model
unless `LLM_PROVIDER` is set). It stays silent while staff has control of the conversation, and
outside a 5-minute reply window it holds messages during quiet hours (21:00–08:00 in the lead's
zone).

The signed Zapier source (`acme-realty-zapier`) needs `X-Signature: sha256=<hex HMAC-SHA256 of the
raw body>`; the seed sets its secret to `acme-zapier-demo-secret` when `ENCRYPTION_KEYS` is set.

### Connecting Twilio (SMS, WhatsApp)

1. Set `MESSAGING_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (api and worker).
2. Set `PUBLIC_API_URL` to the URL Twilio can reach (a tunnel locally). Twilio signs the exact URL
   it calls; a mismatch (http vs https, trailing slash, different host) means every webhook gets 401.
3. On the number (or Messaging Service), set "A message comes in" to
   `POST {PUBLIC_API_URL}/webhooks/twilio/inbound`. Status callbacks are set per message.
4. Add the number to the tenant's `channel_addresses` (E.164). WhatsApp uses the same number unless
   a `whatsapp` address is added.
5. Twilio answers STOP/START/HELP on SMS itself; we still record the opt-out, and send our own
   confirmations on WhatsApp and email.

### Connecting Resend (email)

1. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY` (worker) and `RESEND_WEBHOOK_SECRET` (api, the
   `whsec_...` signing secret of the webhook).
2. Add a webhook to `{PUBLIC_API_URL}/webhooks/resend` with `email.received`, `email.sent`,
   `email.delivered`, `email.bounced`.
3. The tenant's `email` channel address must be on a domain verified in Resend (it is the From and
   the address leads reply to).

### Dead letters and replays

Jobs that fail permanently stay in BullMQ's failed set. Owners and admins:

- `GET /v1/admin/dead-letters`, `POST /v1/admin/dead-letters/{queue}/{jobId}/replay` (a dispatch
  replay revives the outbox row and message first)
- `GET /v1/admin/webhook-events?status=failed`, `POST /v1/admin/webhook-events/{id}/replay`

Replays are safe: ingest is keyed on provider message ids, dispatch on message status. Webhook
events that never matched a tenant (unknown number) are not visible to tenants; query
`webhook_events where organization_id is null` as the operator.

Message status `unknown` means a send may or may not have gone out and reconciliation could not
tell (ADR-0018). Check the provider console before resending manually.

## AI agent

### Choosing a model

The agent uses the scripted mock until you set a provider in `.env`:

```dotenv
LLM_PROVIDER=openrouter        # or gemini, mistral
LLM_MODEL=<model id from the provider's catalog>
LLM_API_KEY=<your key>
# Optional, only if the provider doesn't report cost (OpenRouter does):
LLM_PRICE_INPUT_PER_MTOK=0.10
LLM_PRICE_OUTPUT_PER_MTOK=0.40
```

Restart the worker after changing it. Every run records provider, model, prompt version, tokens
and cost in `agent_runs`.

### Talking to the agent locally

```powershell
pnpm simulate                    # new simulated lead in the first tenant, SMS rules
pnpm simulate --channel email --name "Ana Diaz"
```

Type as the lead; `/state` shows stage, saved answers and offered times; `/quit` exits. Sandbox
replies are stored as delivered and never sent. Simulated leads are real rows named
`Simulator <n>` with 555 numbers; delete them from the dashboard (Phase 6) or leave them.

### Evals

```powershell
pnpm eval                                              # model from .env (mock by default)
pnpm eval --only book                                  # scenarios whose id contains "book"
$env:GRADER="openrouter:<model>"; pnpm eval            # also grade rubrics
pnpm eval --models "openrouter:<a>,gemini:<b>,mistral:<c>"   # comparison report
```

Docker must be running (each run starts a throwaway Postgres). Keys: `OPENROUTER_API_KEY`,
`GEMINI_API_KEY`, `MISTRAL_API_KEY`, falling back to `LLM_API_KEY`. Exit code 1 means a threshold
in `packages/agent/evals/thresholds.json` was missed. Record new prompt versions' scores in
`docs/PROMPTS.md`.

### When a conversation looks wrong

```sql
-- Last runs for a conversation: what the model saw and did
select created_at, trigger, outcome, state_before, state_after, confidence, output->>'sent' as sent,
       guardrail_results, error
from agent_runs where conversation_id = '<id>' order by created_at desc limit 10;

select seq, name, status, input, output from tool_calls where agent_run_id = '<run id>' order by seq;
```

| Symptom                                         | Likely cause and fix                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lead gets "A member of our team will follow up" | A handoff: check `handoffs.reason`. `budget` = monthly cap reached (raise `monthly_llm_budget_cents`); `error` = provider failed on every retry (check the key and rate limits); `unanswerable` = a reply was blocked for an invented number or time. |
| No reply at all                                 | `outcome = skipped`: staff has control, the conversation is in HANDOFF/OPTED_OUT, or quiet hours (a `quiet_hours_release` row exists).                                                                                                                |
| Worker logs `conversation busy` retries         | Normal under bursts: another run holds the conversation lock.                                                                                                                                                                                         |
| `LLM_PROVIDER=... needs LLM_API_KEY` at boot    | Set the key and model, or go back to `LLM_PROVIDER=mock`.                                                                                                                                                                                             |

## Calendars and booking

### Connecting Google Calendar

1. In Google Cloud Console, use the same OAuth client as Google sign-in (`GOOGLE_CLIENT_ID` /
   `GOOGLE_CLIENT_SECRET`). Add the redirect URI `${WEB_ORIGIN}/v1/integrations/google/callback`
   (locally `http://localhost:3000/v1/integrations/google/callback`).
2. On the OAuth consent screen add the scopes `calendar.freebusy` and `calendar.events.owned`.
   While the app is in "Testing", add each tenant's Google account as a test user. Google says
   refresh tokens of apps in Testing expire after 7 days, so expect to reconnect weekly until the
   app is verified.
3. The API and the worker both need `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
   `ENCRYPTION_KEYS`.
4. Signed in as an owner or admin, open `/v1/integrations/google/connect` in the browser (the
   settings UI arrives in Phase 6).

### Connecting Cal.com

`POST /v1/integrations/calcom` with `{"apiKey": "cal_live_…", "eventTypeId": 123}`. Leave out
`eventTypeId` and the error lists the account's event types. The API registers a webhook at
`${PUBLIC_API_URL}/webhooks/calcom/<integrationId>`, so `PUBLIC_API_URL` must be reachable from the
internet (locally, use a tunnel). Availability, buffers and notice come from the Cal.com event
type; the booking rule's working hours are not used.

| Symptom                                                            | Likely cause and fix                                                                                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent hands off with "calendar connection needs to be reconnected" | `integrations.status = 'error'`: the Google token was revoked or expired. Reconnect.                                                                     |
| Appointment stuck in `pending`                                     | The calendar didn't answer when booking. The reconciler (every 60 s) confirms it or releases it within 15 min; check worker logs for `reconcile failed`. |
| Cal.com cancellation not reflected                                 | Check `webhook_events` where `provider = 'calcom:<id>'`. No rows means Cal.com isn't reaching us (URL, tunnel) or the signature fails (401 in API logs). |
| Reminder not sent                                                  | `scheduled_jobs` row `cancelled` with a reason (opted out, appointment no longer confirmed, quiet hours until the appointment).                          |

## Staff alerts and follow-ups

- **Alerts** go by email through `SMTP_URL` (locally Mailpit: http://localhost:58025). Recipients
  are `agent_settings.handoff_notify_emails`, or the tenant's owners and admins when that is empty.
  A missing alert: look for the `notify_staff` row in `outbox` (`last_error` says "no recipients"
  or the SMTP error); dead rows can be replayed.
- **Follow-ups** are `scheduled_jobs` rows of kind `follow_up`. A `cancelled` row records why in
  `payload.result` (lead replied, staff has control, stage, opted out, WhatsApp window closed). The
  agent run for a follow-up has trigger `follow_up` in `agent_runs`. To stop follow-ups for a
  tenant, set `follow_up_sequences.active = false`.

## Connecting HubSpot

1. In HubSpot, an account admin opens Development → Keys → Service keys and creates a key with the
   scopes `crm.objects.contacts.read`, `crm.objects.contacts.write`, `crm.objects.deals.read`,
   `crm.objects.deals.write`, `crm.schemas.contacts.write` and `crm.objects.owners.read`.
   (Legacy private apps can no longer be created.)
2. `POST /v1/integrations/hubspot` with `{"serviceKey": "pat-na1-…"}`. If the account has several
   deal pipelines and none is called `default`, the error lists them; send `pipelineId`. The meeting
   owner is the HubSpot user with your email, else the first user; override with `ownerId`.
3. Connecting creates the contact property `lead_automation_id` (do not edit it in HubSpot).

| Symptom                               | Likely cause and fix                                                                                                                                                                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nothing syncs; integration is `error` | HubSpot rejected the key (revoked, expired or a scope missing). Create a new key and connect again. Leads changed meanwhile sync at their next change.                                                                                                       |
| A sync row is `dead`                  | `outbox.last_error` has HubSpot's message. After repeated temporary failures the job is in the dead-letter list and can be replayed. A permanent error (HubSpot rejected the data) isn't replayable: fix the cause; the lead syncs again at its next change. |
| A duplicate deal, meeting or note     | A timeout during a create (HubSpot has no idempotency key). Rare; merge or delete it in HubSpot.                                                                                                                                                             |

## Dashboard

- **Inbox not live** ("Reconnecting…" stays): open `/v1/events` in the browser; it should hang open
  and print `: ping` every 20 s. If the API log shows `LISTEN` errors, the database URL goes through
  a transaction-mode pooler; use a direct or session-mode connection (ADR-0014). A proxy in front of
  the API must not buffer `text/event-stream`.
- **Stuck in onboarding:** the wizard's Finish lists what's missing. To skip it for a workspace
  (support only): `update organizations set onboarded_at = now() where slug = '<slug>';`.
- **Test chat data:** sandbox leads have `is_sandbox = true`; "Start over" deletes them. They never
  reach phones, calendars or the CRM.
- **Trace links:** set `NEXT_PUBLIC_TRACE_URL` (e.g. `http://localhost:16686/trace/{traceId}`) at
  build time.

## Operations added in later phases

Deployment (Phase 7).
