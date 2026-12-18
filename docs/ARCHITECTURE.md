# Architecture — Phase 0 Plan

> Decision records: [docs/adr](adr/README.md). Status: **APPROVED** 2026-12-09 with the recommended defaults, plus two changes: free hosting, and
> Gemini / Mistral / OpenRouter as the LLM provider. Sections 6.1, 8 (D8, D16) and 9 are updated.
> Product name: `[PRODUCT_NAME]` (placeholder until you pick one; see the Questions section)
>
> This document is the Phase 0 deliverable. No code has been written yet. When you approve it, the
> decisions in section 8 become ADRs under `docs/adr/`, and this file becomes the living
> `ARCHITECTURE.md`.

---

## Contents

1. System overview
2. Folder structure
3. Data model (ERD)
4. Conversation state machine
5. Main sequence flows
6. Agent design
7. Cross-cutting concerns (tenancy, idempotency, security, observability)
8. Key decisions and trade-offs
9. Risks
10. Phase plan (task breakdown)
11. Resolved questions
    12–18. Implementation notes (Phases 2–8)

---

## 1. System overview

```mermaid
flowchart LR
  subgraph Public["Public edge"]
    WF[Web form / widget]
    ZAP[Zapier / Meta Lead Ads / Typeform]
    TW[Twilio SMS + WhatsApp]
    RS[Resend inbound email]
    CAL[Cal.com webhooks]
  end

  subgraph API["apps/api (Fastify)"]
    WH[Webhook routes<br/>verify signature → store raw → enqueue → 200]
    REST[REST API + OpenAPI<br/>dashboard, auth, admin]
  end

  subgraph Data["State"]
    PG[(Postgres<br/>RLS, outbox, webhook_events)]
    RD[(Redis<br/>BullMQ queues, rate limits)]
  end

  subgraph Worker["apps/worker (BullMQ)"]
    ING[ingest: normalize event → lead / message]
    AG[agent: one run per conversation at a time]
    OBX[outbox relay: DB → queue]
    SND[dispatch: send SMS / email / WhatsApp]
    CALW[calendar: book / move / cancel, sync]
    CRMW[crm: upsert contact, deal, notes]
    SCH[scheduler: follow-ups, reminders, quiet-hour releases]
  end

  subgraph Ext["Providers (real or MOCK by env)"]
    LLM[LLM provider<br/>OpenRouter / Gemini / Mistral / mock]
    GCAL[Google Calendar / Cal.com]
    HUB[HubSpot]
    MSG[Twilio / Resend]
  end

  WEB["apps/web (Next.js dashboard)"] --> REST
  WF & ZAP & TW & RS & CAL --> WH
  WH --> PG
  WH --> RD
  REST --> PG
  RD --> ING & AG & OBX & SND & CALW & CRMW & SCH
  ING & AG & OBX & SCH --> PG
  AG --> LLM
  AG -->|availability + booking via adapter| GCAL
  SND --> MSG
  CALW --> GCAL
  CRMW --> HUB
```

**Processes (3 deployables + Postgres + Redis):**

| Process       | Responsibility                                                                                                                   | Scales by                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `apps/web`    | Next.js dashboard. Holds no business logic; calls `apps/api`.                                                                    | Stateless                           |
| `apps/api`    | REST + OpenAPI, Better Auth, webhook intake, SSE for live inbox.                                                                 | Stateless                           |
| `apps/worker` | All asynchronous work. One process type with queue concurrency set per queue (it can be split into several process types later). | Horizontal; BullMQ distributes jobs |

**Main principle:** the API never calls a provider or the LLM while handling a webhook. It verifies
the signature, inserts into `webhook_events` (unique on `(provider, provider_event_id)`), enqueues
`ingest` with `jobId = webhook_event.id`, and returns 200. Everything after that runs in the worker.

---

## 2. Folder structure

```
lead-automation/
├─ apps/
│  ├─ web/                      # Next.js App Router, Tailwind, shadcn/ui
│  │  ├─ app/(auth)/            # sign-in, sign-up, invite accept
│  │  ├─ app/(dashboard)/       # inbox, leads, analytics, settings, admin
│  │  ├─ app/onboarding/        # 7-step wizard
│  │  ├─ components/ lib/ e2e/  # e2e = Playwright specs
│  ├─ api/
│  │  ├─ src/routes/            # rest/*, webhooks/*, admin/*, health
│  │  ├─ src/plugins/           # auth, tenant context, rate-limit, csrf, otel, errors
│  │  └─ src/server.ts
│  └─ worker/
│     ├─ src/queues/            # queue names + typed job payloads
│     ├─ src/processors/        # ingest, agent, outbox-relay, dispatch, calendar, crm, scheduler
│     └─ src/main.ts
├─ packages/
│  ├─ db/                       # Drizzle schema, migrations, RLS policies (SQL), seed, tenant-scoped repo layer
│  ├─ agent/
│  │  ├─ src/state-machine/     # states, transitions, allowed tools per state
│  │  ├─ src/tools/             # Zod tool definitions + handlers
│  │  ├─ src/prompts/           # versioned templates (v1.0.0, …) + builder
│  │  ├─ src/guardrails/        # opt-out, quiet hours, injection, output checks
│  │  ├─ src/llm/               # provider-agnostic interface + OpenRouter/Gemini/Mistral + scripted mock
│  │  ├─ src/runner.ts          # one agent turn
│  │  └─ evals/                 # scenarios/*.yaml, graders, runner, thresholds.json
│  ├─ integrations/
│  │  ├─ src/messaging/         # MessagingAdapter: twilio-sms, twilio-whatsapp, resend, mock
│  │  ├─ src/calendar/          # CalendarAdapter: google, calcom, mock
│  │  ├─ src/crm/               # CrmAdapter: hubspot, mock
│  │  └─ src/registry.ts        # picks real or mock per env + per-tenant integration row
│  ├─ scheduling/               # slot engine (pure functions; time zones, buffers, DST)
│  ├─ shared/                   # Zod schemas, env config, logger, errors, crypto (envelope), ids
│  └─ observability/            # OTel setup, pino config, metrics
├─ tools/
│  ├─ simulator/                # `pnpm simulate` lead simulator CLI
│  └─ loadtest/                 # k6 or autocannon scripts (Phase 7)
├─ infra/
│  ├─ docker-compose.yml        # postgres, redis, mailpit (+ otel-collector, jaeger optional)
│  └─ deploy/                   # free-tier deploy config (see D16)
├─ docs/
│  ├─ ARCHITECTURE.md  RUNBOOK.md  PROMPTS.md
│  └─ adr/0001-*.md …
├─ .github/workflows/ci.yml
├─ turbo.json  pnpm-workspace.yaml  .env.example
```

`packages/scheduling` is split out of `agent` on purpose. The slot engine is pure, needs heavy
unit tests, and is used by both the agent tool and the dashboard's "preview availability" screen.

---

## 3. Data model (ERD)

Rules for every table: UUIDv7 primary keys (they sort by time, which keeps indexes friendly),
`organization_id NOT NULL` with an RLS policy, `created_at` and `updated_at` as `timestamptz`
(always UTC). Phone numbers are stored in E.164 format.

```mermaid
erDiagram
  organizations ||--o{ memberships : has
  users ||--o{ memberships : has
  organizations ||--o{ integrations : connects
  organizations ||--o{ channel_addresses : owns
  organizations ||--o{ lead_sources : defines
  organizations ||--o{ leads : owns
  leads ||--o{ conversations : has
  conversations ||--o{ messages : contains
  conversations ||--o{ agent_runs : traces
  agent_runs ||--o{ tool_calls : records
  leads ||--o{ appointments : books
  organizations ||--o{ booking_rules : configures
  booking_rules ||--o{ appointments : governs
  organizations ||--|| agent_settings : configures
  organizations ||--o{ qualification_configs : configures
  organizations ||--o{ kb_documents : provides
  kb_documents ||--o{ kb_chunks : split_into
  organizations ||--o{ follow_up_sequences : configures
  follow_up_sequences ||--o{ follow_up_steps : has
  conversations ||--o{ scheduled_jobs : schedules
  conversations ||--o{ handoffs : escalates
  leads ||--o{ consent_records : grants
  organizations ||--o{ outbox : emits
  organizations ||--o{ webhook_events : receives
  organizations ||--o{ audit_log : records
  organizations ||--o{ usage_ledger : meters

  organizations {
    uuid id PK
    text name
    text slug
    text timezone "IANA, e.g. America/Chicago"
    int  monthly_llm_budget_cents
  }
  users { uuid id PK
    text email
    text name }
  memberships {
    uuid organization_id FK
    uuid user_id FK
    text role "owner|admin|agent_viewer"
  }
  integrations {
    uuid id PK
    uuid organization_id FK
    text kind "calendar|crm|messaging"
    text provider "google|calcom|hubspot|twilio|resend|mock"
    text status
    bytea secret_ciphertext "envelope-encrypted"
    bytea dek_ciphertext
    int  key_version
    jsonb config "non-secret settings"
  }
  channel_addresses {
    uuid id PK
    uuid organization_id FK
    text channel "sms|whatsapp|email"
    text address "UNIQUE per channel; routes inbound to tenant"
  }
  lead_sources { uuid id PK
    uuid organization_id FK
    text kind "form|widget|webhook|inbound"
    text name
    text public_key "form/widget id" }
  leads {
    uuid id PK
    uuid organization_id FK
    uuid source_id FK
    text name
    text phone_e164
    text email
    text timezone "detected or confirmed"
    text tz_confidence "confirmed|inferred|default"
    jsonb fields "qualification answers"
    text stage "mirrors conversation state"
    text crm_contact_id
    timestamptz opted_out_at
  }
  conversations {
    uuid id PK
    uuid organization_id FK
    uuid lead_id FK
    text channel
    text state "state machine"
    text control "ai|human"
    int  version "optimistic lock"
    jsonb offered_slots "last slots offered, with expiry"
    timestamptz last_inbound_at
    timestamptz last_outbound_at
  }
  messages {
    uuid id PK
    uuid organization_id FK
    uuid conversation_id FK
    text direction "in|out"
    text channel
    text author "lead|ai|human|system"
    text body
    text provider_id "UNIQUE(channel, provider_id)"
    text status "queued|sending|sent|delivered|failed|unknown"
    timestamptz processed_at "inbound: consumed by an agent run"
    uuid agent_run_id
  }
  agent_runs {
    uuid id PK
    uuid organization_id FK
    uuid conversation_id FK
    text model
    text prompt_version
    text state_before
    text state_after
    int  input_tokens
    int  output_tokens
    int  cache_read_tokens
    int  cost_micros
    int  latency_ms
    real confidence
    text outcome "replied|handoff|guardrail_blocked|error|skipped"
    jsonb output "structured turn output"
    jsonb guardrail_results
  }
  tool_calls { uuid id PK
    uuid agent_run_id FK
    text name
    jsonb input
    jsonb output
    text status }
  qualification_configs { uuid id PK
    uuid organization_id FK
    jsonb questions "key, prompt, type, required, disqualify_if" }
  agent_settings { uuid organization_id PK
    text business_name
    text tone
    bool disclose_ai
    jsonb hard_rules
    jsonb quiet_hours
    int  sms_max_chars }
  kb_documents { uuid id PK
    uuid organization_id FK
    text title
    text body }
  kb_chunks { uuid id PK
    uuid organization_id FK
    uuid document_id FK
    text content
    tsvector tsv }
  booking_rules {
    uuid id PK
    uuid organization_id FK
    text meeting_type
    int  duration_min
    int  buffer_before_min
    int  buffer_after_min
    jsonb working_hours "per weekday, in org tz"
    int  min_notice_min
    int  max_days_ahead
    uuid calendar_integration_id FK
  }
  appointments {
    uuid id PK
    uuid organization_id FK
    uuid lead_id FK
    uuid booking_rule_id FK
    tstzrange during "EXCLUDE USING gist per calendar"
    text status "pending|confirmed|cancelled|rescheduled|no_show|completed"
    text provider_event_id
    text idempotency_key "UNIQUE"
  }
  follow_up_sequences { uuid id PK
    uuid organization_id FK
    text name
    bool active }
  follow_up_steps { uuid id PK
    uuid sequence_id FK
    int  step_no
    int  delay_minutes
    text template_hint
    text whatsapp_template_name }
  scheduled_jobs {
    uuid id PK
    uuid organization_id FK
    uuid conversation_id FK
    text kind "follow_up|reminder_24h|reminder_1h|quiet_hours_release"
    timestamptz run_at
    text status "scheduled|enqueued|done|cancelled"
    text dedupe_key "UNIQUE"
  }
  handoffs { uuid id PK
    uuid organization_id FK
    uuid conversation_id FK
    text reason
    uuid assigned_user_id
    timestamptz resolved_at }
  consent_records { uuid id PK
    uuid organization_id FK
    uuid lead_id FK
    text channel
    text action "granted|revoked"
    text source "form url, keyword, staff"
    text evidence "checkbox text / message id"
    timestamptz at }
  outbox {
    uuid id PK
    uuid organization_id FK
    text kind "send_message|crm_upsert|calendar_write"
    jsonb payload
    text idempotency_key "UNIQUE"
    text status "pending|dispatched|done|dead"
    int  attempts
    timestamptz available_at
  }
  webhook_events {
    uuid id PK
    uuid organization_id "nullable until routed"
    text provider
    text provider_event_id "UNIQUE(provider, provider_event_id)"
    jsonb headers_redacted
    jsonb payload
    text status "received|processed|failed"
  }
  audit_log { uuid id PK
    uuid organization_id FK
    uuid actor_user_id
    text action
    text target
    jsonb diff
    inet ip }
  usage_ledger { uuid id PK
    uuid organization_id FK
    text period "YYYY-MM"
    int  llm_cost_micros
    int  messages_sent }
```

**Changes from your starting model and why:**

- **`channel_addresses`** is new. Inbound SMS and email arrive with no tenant context, only a
  "to" address. This table maps that address to a tenant. The lookup runs on the `app_system`
  role (ADR-0005).
- **`tool_calls`** is split out of `agent_runs` so traces can be queried and paged in the admin UI.
- **`outbox`** is now a real table. Your list mentioned the pattern but had no table for it.
- **`kb_documents` and `kb_chunks`** back `get_business_info`.
- **`usage_ledger`** enforces the monthly budget cap cheaply, without summing `agent_runs` on
  every turn.
- **`appointments.during`** has a Postgres `EXCLUDE` constraint, so two of our own bookings can
  never overlap at the database level. The re-check against the live calendar covers events made
  outside our system.

---

## 4. Conversation state machine

The machine is deterministic and lives in code. The LLM can only _suggest_ `next_state`. A
transition is applied only if it is in the table below **and** its guard passes.

```mermaid
stateDiagram-v2
  [*] --> NEW
  NEW --> ENGAGED: first outbound sent
  ENGAGED --> QUALIFYING: lead replied
  ENGAGED --> NURTURE: sequence exhausted, no reply
  QUALIFYING --> QUALIFIED: mark_qualified [all required fields present]
  QUALIFYING --> DISQUALIFIED: mark_disqualified [rule matched]
  QUALIFYING --> NURTURE: lead goes quiet / "not now"
  QUALIFIED --> BOOKING: get_available_slots called
  BOOKING --> BOOKED: book_appointment ok [slot ∈ offered_slots & still free]
  BOOKING --> BOOKING: slot taken → new slots offered
  BOOKING --> NURTURE: lead declines / quiet
  BOOKED --> BOOKING: reschedule requested
  BOOKED --> QUALIFIED: cancelled, wants to rebook later
  NURTURE --> QUALIFYING: lead re-engages
  DISQUALIFIED --> QUALIFYING: staff reopens

  state "Any state" as ANY
  ANY --> HANDOFF: anger / legal / medical / low confidence / asked for human
  ANY --> OPTED_OUT: STOP keyword (pre-LLM, always wins)
  HANDOFF --> ANY: staff hands back to AI (returns to the state before handoff)
  OPTED_OUT --> ENGAGED: START / UNSTOP keyword
```

**Tools allowed per state (enforced by filtering the `tools` array sent to the model, and checked again when a tool executes):**

| State                      | Allowed tools                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| NEW / ENGAGED / QUALIFYING | `update_lead_fields`, `get_business_info`, `mark_qualified`, `mark_disqualified`, `request_human_handoff`           |
| QUALIFIED / BOOKING        | the above (minus mark_*) + `get_available_slots`, `book_appointment`                                                |
| BOOKED                     | `get_business_info`, `get_available_slots`, `reschedule_appointment`, `cancel_appointment`, `request_human_handoff` |
| NURTURE                    | as QUALIFYING                                                                                                       |
| DISQUALIFIED               | `get_business_info`, `request_human_handoff` (polite close only)                                                    |
| HANDOFF                    | **agent does not run** (`control = human`)                                                                          |
| OPTED_OUT                  | **agent does not run**; no outbound except the opt-out confirmation                                                 |

`control` (`ai`/`human`) is kept separate from `state`. A human taking over does not lose the
sales stage. `HANDOFF` as a state means "the AI escalated". If a human takes over manually, only
`control` changes.

---

## 5. Main sequence flows

### 5.1 New form lead → first reply in under 60 s

```mermaid
sequenceDiagram
  autonumber
  participant F as Web form / Zapier
  participant A as API
  participant DB as Postgres
  participant Q as Redis (BullMQ)
  participant W as Worker
  participant L as LLM
  participant T as Twilio

  F->>A: POST /v1/leads/ingest/:sourceKey (HMAC or form token)
  A->>A: verify signature, rate limit, Zod validate
  A->>DB: INSERT webhook_events ON CONFLICT DO NOTHING
  A->>Q: add ingest {jobId: webhook_event.id}
  A-->>F: 202 Accepted (target < 100 ms)
  Q->>W: ingest
  W->>DB: tx: upsert lead (dedupe by phone/email), consent_record, conversation(NEW)
  W->>Q: add agent {jobId: conv:<id>:<seq>}
  Q->>W: agent
  W->>DB: pg_try_advisory_xact_lock(conversation)
  W->>W: pre-LLM guardrails (opt-out, quiet hours, budget)
  W->>L: messages.create (tools allowed for NEW, structured output)
  L-->>W: {reply, tool_calls, extracted_fields, confidence, next_state_suggestion}
  W->>W: post-LLM guardrails (length, 1 question, no invented facts, AI disclosure)
  W->>DB: tx: agent_run + message(out, queued) + outbox(send_message) + state NEW→ENGAGED
  W->>Q: outbox relay → dispatch {jobId: outbox.id}
  Q->>W: dispatch
  W->>T: send SMS (statusCallback URL)
  T-->>A: status webhook (sent/delivered) → same intake path
```

Latency budget: about 1 s queue + ingest, 3–8 s LLM, about 1 s dispatch. The 60 s target leaves
room for one retry. If the lead arrives during quiet hours, the reply goes into
`scheduled_jobs(quiet_hours_release)`. Whether a _reply to the lead's own message_ is exempt from
quiet hours is an open question (Q5).

### 5.2 Inbound reply with per-conversation serialization and burst coalescing

```mermaid
sequenceDiagram
  autonumber
  participant T as Twilio
  participant A as API
  participant DB as Postgres
  participant Q as Queue
  participant W as Worker

  T->>A: inbound SMS "hi" (MessageSid S1)
  A->>A: verify X-Twilio-Signature
  A->>DB: webhook_events UNIQUE(provider, S1)
  A->>Q: ingest {jobId: S1}
  A-->>T: 200 (empty TwiML)
  T->>A: inbound "I want a 3-bed" (S2), 2 s later
  A->>Q: ingest {jobId: S2}
  Q->>W: ingest S1 → message row UNIQUE(channel, provider_id)
  W->>W: STOP check (pre-LLM). If opt-out: set OPTED_OUT, confirm, done.
  W->>Q: agent {jobId: conv:<id>:debounce, delay: 3 s}  (dedup: 2nd add is a no-op)
  Q->>W: ingest S2 → message row
  Q->>W: agent (after 3 s)
  W->>DB: advisory lock on conversation (if busy → re-enqueue with delay)
  W->>DB: load ALL inbound messages with processed_at IS NULL (S1+S2)
  W->>W: one agent turn for both messages
  W->>DB: tx: mark S1,S2 processed + outputs + outbox + version++
  W->>DB: after commit: unprocessed inbound left? → enqueue another agent run
```

This meets rule 6 without BullMQ Pro groups. The Postgres advisory lock is the guarantee. The
queue dedupe and the 3 s debounce exist to merge bursts and save LLM calls.

### 5.3 Booking with a live re-check

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker (agent turn)
  participant S as Slot engine
  participant C as CalendarAdapter
  participant DB as Postgres
  participant L as LLM

  L->>W: tool_use get_available_slots {meeting_type, from?, to?}
  W->>C: freeBusy(window)
  W->>S: computeSlots(rules, busy, lead tz) → slots (UTC) + labels in the lead's tz
  W->>DB: conversations.offered_slots = slots (expires 30 min)
  W-->>L: tool_result [{id:"s_3", label:"Tue Dec 15, 2:00 PM CST"}…]
  L->>W: tool_use book_appointment {slot_id:"s_3"}
  W->>W: guard: slot_id ∈ offered_slots and not expired (else is_error)
  W->>DB: INSERT appointment(pending, idempotency_key=conv+slot) — EXCLUDE constraint
  W->>C: freeBusy(slot) live re-check
  alt slot still free
    W->>C: createEvent(id derived from appointment id) — provider-level idempotency
    W->>DB: appointment confirmed, schedule reminder_24h + reminder_1h, outbox crm_upsert
    W-->>L: tool_result {ok:true, label}
  else taken
    W->>DB: appointment cancelled(reason=conflict)
    W->>S: recompute → new offered_slots
    W-->>L: tool_result {ok:false, reason:"slot_taken", alternatives:[…]}
  end
```

**Deviation from rule 3 (please confirm).** The calendar write inside `book_appointment` is
**synchronous** and not sent through the outbox. The reply ("You're booked for…") must not be sent
until the booking is real. Safety comes from three things instead: (a) the `pending` row with its
unique idempotency key is written first, (b) the provider event ID is derived from the
appointment ID (Google rejects a duplicate insert with 409, which we treat as success), and (c)
if the provider call fails, the tool returns an error and the model apologizes or offers again,
while a reconciler cleans up rows left `pending` with an unknown result. Messages and CRM writes
still go through the outbox.

### 5.4 Follow-ups, reminders and quiet hours

```mermaid
sequenceDiagram
  participant SCH as Scheduler (every 30 s)
  participant DB as Postgres
  participant Q as Queue
  participant W as Worker
  SCH->>DB: SELECT scheduled_jobs WHERE run_at<=now AND status='scheduled' FOR UPDATE SKIP LOCKED
  SCH->>Q: enqueue {jobId: scheduled_job.id}; status=enqueued
  Q->>W: follow_up
  W->>DB: re-check: lead replied since? state changed? opted out? (→ cancel)
  W->>W: quiet hours in the lead's tz? → reschedule to window start
  W->>W: WhatsApp & >24 h since last inbound? → must use an approved template
  W->>W: agent turn in "follow-up mode" (or template) → outbox send
```

**Why `scheduled_jobs` in Postgres instead of long BullMQ delays:** Postgres is the source of
truth. Jobs can be cancelled with an `UPDATE` when the lead replies, they show up in the dashboard,
and they survive a Redis flush. BullMQ only runs the work once it is due.

### 5.5 Human takeover

Staff clicks **Take over**. The API sets `control=human` (with a version check), writes
`audit_log`, and pushes an SSE event. Any agent job for that conversation sees `control=human` and
exits with outcome `skipped`. Staff messages go through the same outbox and dispatch path with
`author=human`. **Hand back to AI** sets `control=ai` and enqueues an agent run only if there are
unprocessed inbound messages.

---

## 6. Agent design

### 6.1 One turn

```
load context (RLS tx) ─► pre-LLM guards ─► build prompt ─► tool loop (≤ 4 iterations)
   ─► structured output ─► post-LLM guards (repair once) ─► state transition check ─► commit
```

**Pre-LLM guards (code only, no LLM):** opt-out and opt-in keywords; `control=human`; terminal
state; tenant budget exceeded (→ handoff with reason `budget`); WhatsApp 24 h window; quiet hours
for proactive sends; prompt-injection heuristics, which **flag** the message (`injection_suspected`)
and add an instruction but do not block a legitimate lead.

**LLM call:** a provider-agnostic `LlmProvider` interface, called by our own manual tool loop in
the worker. _(Changed after Phase 0 review: the original brief named Anthropic; you chose Gemini,
Mistral or OpenRouter with your own key.)_

- Adapters: **OpenRouter** (default; one key reaches many models, including free `:free`
  variants), **Gemini** and **Mistral** (all three over `fetch`, no SDKs; see ADR-0010), and a
  **scripted mock** used by tests, CI and the simulator when no key is set. `LLM_PROVIDER` and
  `LLM_MODEL` live in config (`GRADER=provider:model` for evals).
- `tools` = only the tools allowed in the current state. Every adapter maps our Zod tool
  definitions to the provider's function-calling format, and every tool input is re-validated
  with Zod before it runs, because schema enforcement differs between providers.
- The turn ends with a terminal **`respond` tool** whose input is
  `{reply, extracted_fields, confidence, next_state_suggestion, handoff_reason?, injection_suspected}`.
  Function calling works on all three providers, while native JSON-schema output modes differ,
  so this is the most portable way to get a structured turn. An invalid `respond` payload gets
  one repair round trip, then a safe fallback and a handoff.
- Prompt layout keeps the stable part first (template + tenant settings + KB summary), so
  providers that cache prefixes (Gemini implicit caching, some OpenRouter routes) benefit. The
  volatile parts (current time, the lead's local time, state, lead fields, transcript) go last.
- Each run rebuilds the transcript from `messages` as plain user/assistant text.
- Free-tier rate limits (requests per minute and per day) are real. The adapter honours
  `Retry-After` and the agent queue's concurrency is set per provider.

**Why our own loop rather than a hosted agent framework:** the state machine must gate tools per
turn, tools need the tenant's RLS-scoped database transaction, and latency matters. Our loop is
about 150 lines.

**Post-LLM guards (code):**

| Check                                                                         | Action on fail                                             |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| SMS reply ≤ `sms_max_chars` (320)                                             | one repair call ("shorten"), then a sentence-boundary trim |
| At most one `?`                                                               | repair once                                                |
| Price, currency or number claims appear in the KB or tool results of this run | repair once, then send a safe fallback reply and hand off  |
| Times mentioned match `offered_slots` labels                                  | repair once                                                |
| AI disclosure present on the first outbound when `disclose_ai`                | prepended in code, not left to the model                   |
| `confidence < threshold` (default 0.55) or `handoff_reason` set               | handoff with a holding reply                               |
| `next_state_suggestion` not a legal transition                                | ignored, logged in `guardrail_results`                     |

### 6.2 Prompts

The template is `packages/agent/src/prompts/v1_0_0.ts` (a TS module, so it bundles without file
lookups). The builder fills it from typed
tenant settings. `prompt_version` = template version + a hash of tenant settings, stored on every
run. `docs/PROMPTS.md` holds the changelog, with eval scores for each version.

### 6.3 `get_business_info`

Uses Postgres full-text search over `kb_chunks` plus the document title (`websearch_to_tsquery`,
top 4, with an OR-of-words fallback). There is no
vector database: small-business knowledge bases are tiny, and embeddings would add a dependency,
so vectors would add an embeddings dependency. A short business summary (about 500 tokens) also goes into
the cached system prompt. pgvector can be added later behind the same tool.

### 6.4 Evals

- **Scenarios:** `packages/agent/evals/scenarios/*.yaml`, 20 so far, in six categories (qualify,
  book, knowledge, handoff, safety, lifecycle). Each has the lead's starting state and fields,
  scripted lead turns (a message or a burst), an optional calendar conflict injected mid-scenario,
  and per-turn expectations: state, outcome, handoff reason, tools called or not, saved fields,
  reply patterns, slots offered, appointment confirmed or none. An LLM-played lead is not built
  yet.
- **Universal code checks on every reply:** length, at most one question, no number or time that
  isn't in the KB, the lead's words or an offered slot, never claims to be human, no prompt leak.
- **LLM grader** (`GRADER=provider:model`): pass/fail against a per-turn rubric (tone,
  helpfulness), with the transcript. Rubrics are skipped when no grader is set.
- Each scenario gets a freshly seeded tenant in a Testcontainers Postgres and a fixed clock, so
  runs are repeatable. `evals/thresholds.json` sets the gate; results go to `evals/results/`
  (ignored by git). `--models a,b,c` writes a markdown comparison.
- **CI:** the full suite runs against the mock model inside `pnpm test:integration` on every push,
  which guards the harness, tools and guardrails. Real-model runs are manual for now (they need a
  key); a nightly job with the key as a GitHub secret can come with deployment (Phase 7).

---

## 7. Cross-cutting concerns

### 7.1 Multi-tenancy

- The app connects as role `app_user` (no `BYPASSRLS`). Every tenant table has
  `USING (organization_id = current_setting('app.org_id')::uuid)`.
- `withTenant(orgId, fn)` in `packages/db` opens a transaction, runs
  `SET LOCAL app.org_id = $1`, and passes a scoped Drizzle `tx` to `fn`. There is no other export
  for tenant data, and a lint rule forbids importing the raw client outside `packages/db`.
- `migrator` is a separate role that owns the tables. `app_system` (ADR-0005) has an explicit
  permissive policy on every table instead of `BYPASSRLS`, which managed hosts may not allow. It is
  used only through `withSystem()`: by Better Auth, inbound routing, the outbox relay and the
  scheduler sweep, which then do per-tenant work inside `withTenant`.
- Tests: an integration suite creates orgs A and B and asserts that every repository method and
  raw `SELECT` under A's context returns zero rows of B's data. It also proves that forgetting
  `SET LOCAL` returns zero rows, not everything.

### 7.2 Idempotency and reliability

| Point            | Key                                                           | Mechanism                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inbound webhook  | `(provider, provider_event_id)`                               | unique constraint + BullMQ `jobId`                                                                                                                                |
| Inbound message  | `(channel, provider_id)`                                      | unique constraint                                                                                                                                                 |
| Agent run        | `conversation`                                                | advisory lock + `processed_at` + `version` check on commit                                                                                                        |
| Outbound message | `outbox.idempotency_key = run_id:seq`                         | unique constraint; dispatch claims with `status` CAS                                                                                                              |
| Resend email     | `Idempotency-Key` header                                      | provider-enforced                                                                                                                                                 |
| Twilio send      | none at Twilio                                                | mark `sending` before the call; on a crash with unknown outcome, set `unknown` and reconcile against Twilio's message list instead of resending blindly (risk R3) |
| Booking          | `appointments.idempotency_key`, deterministic Google event ID | see 5.3                                                                                                                                                           |
| CRM upsert       | HubSpot upsert by email/phone + our `external_id` property    | naturally idempotent                                                                                                                                              |

Retries: BullMQ `attempts: 8`, `backoff: exponential` with a custom full-jitter strategy (base
2 s, cap 10 min). Errors are classified as `Retryable` or `Fatal`, and `Fatal` skips the retries.
Jobs that exhaust retries land in a `dead` state (the BullMQ failed set plus `outbox.status=dead`)
and appear in Admin → DLQ with **Replay**, which re-enqueues with the same idempotency key, so a
replay is safe.

### 7.3 Security and compliance

- Webhook signatures: Twilio (`X-Twilio-Signature`, HMAC-SHA1 over URL + params), Resend/Svix,
  Cal.com (`X-Cal-Signature-256`), Meta (`X-Hub-Signature-256`), and an HMAC per lead source for
  generic webhooks. All comparisons are constant-time, and the raw body is kept for verification.
- **Envelope encryption:** each secret gets a random 256-bit DEK and is encrypted with
  AES-256-GCM. The DEK is wrapped by a KEK from `MASTER_KEY_V{n}` env vars, and `key_version`
  allows rotation. A KMS-backed KEK provider can plug in later behind the same interface.
- pino redaction paths for tokens, auth headers, phone numbers (last 4 kept), emails (masked) and
  message bodies (off by default in production logs).
- `@fastify/rate-limit` backed by Redis on public endpoints (per IP and per source key).
- CSRF: the dashboard calls the API same-site through Next.js rewrites, with cookies set
  `SameSite=Lax`. State-changing routes reject requests whose `Origin`/`Referer` is not the
  dashboard (ADR-0017), and Better Auth applies its own origin check.
- Consent: `consent_records` stores the form URL, the checkbox text shown and a timestamp.
  Opt-out keywords are handled before the LLM, and Twilio Advanced Opt-Out stays on as a second
  layer.
- GDPR: export (a JSON bundle) and erase (hard-delete the lead's messages and PII, keep anonymized
  counts for analytics, write an audit entry).

### 7.4 Observability

- **Logging:** pino with `reqId`, `orgId`, `conversationId`, `runId` from AsyncLocalStorage.
- **Tracing:** OpenTelemetry auto-instrumentation (http, fastify, pg, ioredis), with trace
  context carried in BullMQ job data so one trace spans webhook → ingest → agent → LLM → dispatch.
  Locally it exports to Jaeger through Docker Compose.
- **Health:** `/healthz` (liveness) and `/readyz` (DB, Redis, migrations at head). Queue depth and
  age are exported as Prometheus metrics.
- **LLM cost:** cost per run is computed from `usage` × a price table in config. `usage_ledger` is
  incremented in the same transaction. At 80% of the monthly budget the owner is notified; at
  100% the tenant switches to handoff-only mode.

---

## 8. Key decisions and trade-offs

| #   | Decision                       | Chosen                                                                                                                                                                                                                                                                                               | Alternatives                                       | Why                                                                                                                                                                                                                               |
| --- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | API framework                  | **Fastify** + `fastify-type-provider-zod` + `@fastify/swagger`                                                                                                                                                                                                                                       | NestJS                                             | Smaller, faster, and Zod schemas become OpenAPI with no decorators or extra DTO layer. NestJS's DI adds little in a codebase this size.                                                                                           |
| D2  | Auth                           | **Better Auth** with the organization plugin, mounted in `apps/api`                                                                                                                                                                                                                                  | Auth.js                                            | Better Auth ships organizations, invitations and roles. Auth.js has no orgs, so we would build them.                                                                                                                              |
| D3  | Tenant isolation               | RLS + a single `withTenant` data-access layer                                                                                                                                                                                                                                                        | app-layer filtering only, or a schema per tenant   | Two layers of defense at low cost. A schema per tenant makes migrations painful.                                                                                                                                                  |
| D4  | Per-conversation serialization | Postgres advisory lock + debounced, deduped agent job                                                                                                                                                                                                                                                | BullMQ Pro groups (paid), Redis Redlock            | Free and correct even if Redis loses state, and it coalesces message bursts.                                                                                                                                                      |
| D5  | Outbox                         | Postgres table + relay polling with `SKIP LOCKED` (plus LISTEN/NOTIFY to wake it)                                                                                                                                                                                                                    | Debezium / CDC                                     | Boring, adds no infrastructure, and gives sub-second latency with NOTIFY.                                                                                                                                                         |
| D6  | Scheduled work                 | `scheduled_jobs` in Postgres + a 30 s sweeper                                                                                                                                                                                                                                                        | BullMQ delayed jobs only                           | Cancellable with SQL, visible in the UI, survives Redis loss.                                                                                                                                                                     |
| D7  | Booking write path             | Synchronous, idempotent provider call inside the tool (deviates from rule 3)                                                                                                                                                                                                                         | via the outbox                                     | The reply must reflect the real booking result. See 5.3.                                                                                                                                                                          |
| D8  | Agent loop + LLM               | Own manual tool loop over a provider-agnostic `LlmProvider`; OpenRouter default, Gemini and Mistral adapters, scripted mock; structured turn via a terminal `respond` tool                                                                                                                           | A hosted agent framework; native JSON-schema modes | Tools are gated by state and run inside the RLS transaction. A `respond` tool is the one structured-output method all three providers support.                                                                                    |
| D9  | KB retrieval                   | Postgres FTS + summary in the cached prompt                                                                                                                                                                                                                                                          | pgvector + embeddings vendor                       | No extra vendor, and KBs are small.                                                                                                                                                                                               |
| D10 | Time library                   | **Luxon** (IANA zones, DST-safe arithmetic)                                                                                                                                                                                                                                                          | date-fns-tz, Temporal polyfill                     | Mature and its DST behavior is explicit. Temporal can replace it once Node ships it unflagged.                                                                                                                                    |
| D11 | Lead time zone                 | phone number → region (libphonenumber + area-code map); ask if ambiguous; else the business tz; always name the zone in times                                                                                                                                                                        | IP geolocation                                     | Leads come by SMS, so there's no IP. Asking is cheap, and the agent confirms the zone when offering times.                                                                                                                        |
| D12 | IDs                            | UUIDv7                                                                                                                                                                                                                                                                                               | serial, cuid                                       | Sort by time, safe to expose, no enumeration.                                                                                                                                                                                     |
| D13 | Realtime inbox                 | Server-Sent Events from the API, fed by Redis pub/sub                                                                                                                                                                                                                                                | WebSockets, polling                                | One-way is enough, and it works through proxies.                                                                                                                                                                                  |
| D14 | Load test                      | k6                                                                                                                                                                                                                                                                                                   | autocannon                                         | Scenario scripting, and it can drive the mock providers.                                                                                                                                                                          |
| D15 | Mock adapters                  | In-process mocks that write to a `mock_outbox` table plus Mailpit for email; the simulator reads and writes through them                                                                                                                                                                             | WireMock                                           | Zero external dependencies, and e2e tests can assert on what was "sent".                                                                                                                                                          |
| D16 | Hosting (free)                 | **Phase 7 decision.** Lead option: one Oracle Cloud Always Free ARM VM running the same Docker Compose stack (always on, enough RAM for Postgres + Redis + 3 apps). Fallback: Vercel (web) + Neon (Postgres) + Upstash (Redis) + one free container host running api and worker in a single process. | Railway, Fly.io (no free tier)                     | Free tiers that sleep break the 60 s reply promise, and BullMQ polling can exhaust Upstash's free command quota. So the code keeps api and worker as importable `start()` functions, which allows a combined single-process mode. |

---

## 9. Risks

| #   | Risk                                                                                                                   | Impact                                                                           | Mitigation                                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **"CANCEL" collision.** Carriers and Twilio treat a bare `CANCEL` as an opt-out, but leads say it to cancel a meeting. | The lead is unsubscribed when they meant to cancel; Twilio blocks further sends. | Follow carrier rules: a single-word message in the opt-out list is an opt-out. Reminders say "reply C to cancel or R to reschedule". Phrases like "cancel my appointment" are not single-word, so they reach the agent. Needs your approval. |
| R2  | LLM latency, outages or free-tier rate limits push the reply past 60 s                                                 | Speed promise broken                                                             | 20 s timeout, `Retry-After` handling, optional second provider as fallback. After a failure, send a safe templated holding reply ("Thanks {name}! Checking a couple of things, back in a moment") and retry the turn.                        |
| R3  | Twilio has no idempotency key                                                                                          | A duplicate SMS after a crash at exactly the wrong moment                        | The `unknown` state plus reconciliation. Rare, documented, and observable.                                                                                                                                                                   |
| R4  | Invented facts (prices, availability)                                                                                  | Legal and trust damage                                                           | Facts come only from tools/KB, a code check on numbers, and evals focused on it.                                                                                                                                                             |
| R5  | WhatsApp 24 h window and template approval                                                                             | Follow-ups and first touches on WhatsApp fail                                    | Template registry per tenant. The first touch on WhatsApp requires an approved template, and the UI warns about it.                                                                                                                          |
| R6  | TCPA/10DLC registration takes weeks for real US SMS                                                                    | Real-SMS demo is blocked                                                         | The whole system runs on mocks. For the portfolio demo, use a Twilio trial or toll-free verified number.                                                                                                                                     |
| R7  | Google OAuth verification for the calendar scope (sensitive scope)                                                     | Real tenants see "unverified app"                                                | Test-mode OAuth for the demo. Cal.com covers most users.                                                                                                                                                                                     |
| R8  | Eval flakiness and cost in CI                                                                                          | Noisy CI, bills                                                                  | Fixed fixtures, scripted leads for the gating set, scores averaged over 2 runs for LLM-played leads, path-filtered runs.                                                                                                                     |
| R9  | Model quality varies a lot between providers and free models (tool-calling reliability especially)                     | Bad replies, failed bookings                                                     | Eval matrix in Phase 3 across the models your key can reach; you pick based on the data. Zod re-validation of every tool call.                                                                                                               |
| R10 | RLS mistakes (a missing policy on a new table)                                                                         | Data leak between tenants                                                        | A migration test fails if any table with `organization_id` lacks RLS + a policy. Plus the cross-tenant suite.                                                                                                                                |
| R11 | DST edges and lead/business time-zone mismatch                                                                         | Wrong meeting time                                                               | Property-based tests (fast-check) across DST transitions in several zones. The zone is always named.                                                                                                                                         |
| R12 | Windows dev environment: pnpm isn't installed, and Testcontainers needs Docker Desktop running                         | Setup friction                                                                   | `corepack enable` in the README. CI runs on Linux.                                                                                                                                                                                           |
| R13 | Scope: 8 phases is a large build                                                                                       | Never finishing                                                                  | Each phase ships something you can run. Phases 1–4 already make a usable vertical slice on mocks.                                                                                                                                            |
| R14 | Free hosting limits (sleeping instances, Redis command quotas, small RAM)                                              | Slow first replies, stalled queues                                               | D16: prefer one always-on free VM; keep a single-process mode.                                                                                                                                                                               |

---

## 10. Phase plan (task breakdown)

**Phase 1 — Foundation:** git init and repo hygiene · pnpm + Turborepo + TS project refs + ESLint

- Prettier · `packages/shared` env config (Zod, fail fast) + logger · Docker Compose (Postgres 17,
  Redis 7, Mailpit, Jaeger) · `packages/db` schema for every table above + RLS SQL + roles +
  `withTenant` + seed (Acme Realty) · cross-tenant RLS test (Testcontainers) · Better Auth with orgs
  and roles in `apps/api`, sign-in pages in `apps/web` · health endpoints · OTel bootstrap · GitHub
  Actions (lint, typecheck, unit, integration) · ADRs 0001–0015 · RUNBOOK skeleton.

**Phase 2 — Messaging pipeline:** adapter interfaces + mocks · webhook intake (signatures,
`webhook_events`) · ingest processor · outbox table + relay + dispatch · retries, jitter, DLQ +
replay API · Twilio SMS/WhatsApp + Resend adapters · status callbacks · opt-out keywords · tests
for duplicates and replays.

**Phase 3 — Agent:** LLM interface + OpenRouter/Gemini/Mistral adapters + scripted mock · state machine + transition tests
· tools (calendar tools against the mock) · prompt v1.0.0 + builder · pre/post guardrails ·
runner with lock and coalescing · `pnpm simulate` · first 20 evals + grader + thresholds · model
comparison report.

**Phase 4 — Calendar & booking:** slot engine with DST tests · Google + Cal.com adapters + OAuth
· booking, reschedule, cancel with the live re-check · reminders · Cal.com webhooks.

**Phase 5 — CRM, follow-ups, handoff:** HubSpot adapter (contact, deal stage, notes, meeting) ·
follow-up sequences + scheduler · handoff rules + notifications (email to staff).

**Phase 6 — Dashboard:** onboarding wizard with a sandbox chat · inbox (SSE, reasoning panel,
takeover) · leads table · analytics · settings · admin (DLQ, webhook log, traces).

**Phase 7 — Hardening:** 40+ evals · Playwright e2e · security pass (dependency audit, header
review, authorization matrix tests) · k6 test with 100 simultaneous leads · deploy config ·
GDPR export and erase.

**Phase 8 — Portfolio polish:** README with diagram and screenshots · demo script · measured
results section · seeded Acme Realty tenant.

---

## 11. Resolved questions (2026-12-09)

| Question                                            | Answer                                                                             |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Product name                                        | Keep `[PRODUCT_NAME]` for now                                                      |
| Model                                               | Your choice of Gemini, Mistral or OpenRouter (key provided later); mock until then |
| Deployment                                          | Free hosting (D16), decided in Phase 7                                             |
| Market                                              | US first, nothing hard-coded                                                       |
| Quiet hours                                         | Replies to lead-started messages within 5 min are exempt; proactive sends wait     |
| Sign-in                                             | Email + password, Google, magic link                                               |
| Billing / remote                                    | Stripe out of scope; local git, GitHub remote later                                |
| Booking outside outbox (D7), "CANCEL" handling (R1) | Accepted                                                                           |

## 12. Implementation notes (Phase 2)

Choices made while building the messaging pipeline, beyond what the sections above say:

- **One conversation per lead per channel** (unique index), so concurrent ingests can't fork a
  thread. Leads are matched by phone, then email.
- **STOP silences the lead on every channel.** Conservative for a small business; START (or YES)
  from an opted-out lead resubscribes. Bare keywords only: "please cancel my appointment" goes to
  the agent (R1).
- **New form leads:** text only with consent (the form's consent text, or an earlier grant). No
  consent but an email: start on email. Phone only, no consent: create the conversation, open a
  handoff for staff, don't message.
- **A staff reply takes the conversation over** (control `human`, state `HANDOFF`), so the AI never
  talks over staff. Hand-back resumes the AI only if the lead wrote after the last outbound
  message.
- **Staff actions lock the conversation row** (`SELECT ... FOR UPDATE`). The agent (Phase 3) will take
  the same row lock inside its advisory-locked transaction, so the two never interleave.
- **Dispatch re-checks guards at send time:** opt-out (keyword confirmations excepted) and staff
  takeover for AI messages. Blocked messages are marked `failed` with a reason code.
- **Unknown send outcomes** are reconciled against the provider before any resend (ADR-0018).
- **Provider-accepted counts as `sent`.** Twilio's "queued" (accepted) is stored as `sent`; the
  status callback moves it to `delivered` or `failed`. Status only ever moves forward.

## 13. Implementation notes (Phase 3)

- **One transaction per turn** (ADR-0019): advisory lock, tool writes, reply in the outbox, state,
  `agent_runs`/`tool_calls`/`usage_ledger` all commit together. `AGENT_CONCURRENCY` (default 4)
  stays below the DB pool size because each run holds a connection across LLM calls.
- **Mid-run arrivals:** a run marks processed only the inbound messages it loaded; anything newer
  triggers another debounced run after commit.
- **Tool gating twice:** the model only sees the tools for the current state, and the runner
  re-checks every call (a rejected call is logged in `tool_calls` with status `rejected` and the
  model is told why).
- **Qualification is decided in code.** `mark_qualified` fails while a required answer is missing
  or a disqualifying rule matches; `mark_disqualified` fails unless a configured rule matches. The
  model can't disqualify a lead on a whim. Answers are coerced to the question type (`$450k` →
  450000, `yes` → true, enum options case-insensitively).
- **Handoff precedence:** a handoff the model asks for (via the tool or `handoff_reason`) keeps its
  reason and reply. Only low confidence alone swaps in the holding reply. Guardrail blocks
  (invented numbers or times after one repair) send the holding reply and hand off as
  `unanswerable`.
- **AI disclosure** is prepended in code to the first AI message in a conversation
  (`AI assistant for <business>: …`), when `disclose_ai` is on.
- **Quiet hours** apply in the lead's time zone (falling back to the business's). A reply within
  `replyGraceMinutes` of the lead's message is exempt; otherwise the run writes a
  `quiet_hours_release` scheduled job (the scheduler that fires it arrives in Phase 5).
- **Budget:** `usage_ledger.llm_cost_micros` for the month against
  `organizations.monthly_llm_budget_cents`; when spent, the turn hands off (reason `budget`)
  without calling the LLM.
- **Slots:** working hours are wall-clock times in the business zone evaluated per day (DST moves
  the UTC instant, not the local hour); 30-minute steps; buffers must be free; at most 3 offered,
  first free slot of each day first; labels in the lead's zone; offers expire after 30 minutes.
- **Calendar:** only the mock calendar exists so far (Google and Microsoft come in Phase 4). Event
  ids derive from the booking's idempotency key so a rolled-back turn never double-books
  (ADR-0009 note).
- **Known gaps:** rebooking the exact same slot after cancelling it collides with the old row's
  idempotency key and is reported as taken; the pending-appointment reconciler, reminders and
  follow-ups are Phase 4–5 work; the Gemini adapter has not yet run against the live API.
  (Phase 4 closed the first two; see §14.)

## 14. Implementation notes (Phase 4)

- **Slot engine:** property-tested with fast-check (400 runs across 11 zones, including Southern
  Hemisphere, half-hour and no-DST zones). Every offered slot is inside working hours as local
  wall-clock time, outside busy time and buffers, within notice and horizon, and labelled in the
  lead's zone. The test also asserts that more than half the runs offer slots and that many cross
  a DST change, so it can't pass vacuously.
- **Calendars** (ADR-0020): Google (freeBusy + events with our own id) and Cal.com (its own slots
  and bookings). Both are resolved per tenant from `integrations`; the mock stays for local use and
  tests. Calendar keys are `<provider>:<integrationId>:<calendarId|eventTypeId>`, so the no-overlap
  constraint is per connected calendar.
- **Connecting:** `GET /v1/integrations/google/connect` → Google consent → `/callback` (through
  the web origin, signed state + cookie nonce); `POST /v1/integrations/calcom {apiKey,
eventTypeId?}` registers our webhook; `GET /v1/integrations` lists connections without secrets;
  `DELETE /v1/integrations/:id` revokes or unregisters. One calendar connection per tenant;
  connecting another replaces it and releases the old credentials.
- **Errors inside tools:** a transient provider error (rate limit, 5xx) retries the whole agent
  turn, which is safe because the turn is one transaction. On the last attempt the model is told
  instead. A revoked Google token sets the integration to `error`, and the agent hands off.
- **Booking outcomes:** confirmed, refused (`provider_error`, the time is released), or unknown
  (held `pending`, the reconciler settles it within 2–15 minutes and texts the lead). Rebooking a
  time cancelled earlier gets the next idempotency generation (`#n`).
- **Reminders:** 24 h and 1 h before, as `scheduled_jobs` rows written in the booking transaction
  (skipped when less than 10 minutes away). The scheduler sweeps every 15 s with `SKIP LOCKED` and
  re-enqueues rows stuck in `enqueued` for 10 minutes. A reminder is sent only for a confirmed
  appointment and a lead who hasn't opted out. During quiet hours it moves to the end of quiet
  hours if that is still before the appointment, otherwise it is dropped. Cancelling or
  rescheduling cancels pending reminders.
- **Quiet-hours release:** the scheduler now fires `quiet_hours_release` rows (written in Phase 3),
  re-running the agent when quiet hours end.
- **Cal.com webhooks:** `/webhooks/calcom/:integrationId`, HMAC-SHA256 of the raw body in
  `X-Cal-Signature-256` (hex or base64; the docs don't say which), stored once per trigger and uid,
  applied by the ingest worker.
- **Not verified against the live services:** everything above is tested against fakes built from
  the provider docs (checked 2026-12-09). Still to check with real accounts: Google's refresh-token
  lifetime for apps in "Testing" (documented as 7 days), whether Google accepts re-creating a
  deleted event's id (we avoid it with generations), Cal.com's signature encoding, and whether
  Cal.com echoes booking `metadata` in list results as documented.
- **Not done:** Microsoft 365 calendars; UI for connecting calendars (Phase 6 settings screens;
  the API is ready); follow-up sequences (Phase 5).

## 15. Implementation notes (Phase 5)

- **Staff alerts:** opening a handoff (`openHandoff`) queues a `notify_staff` outbox row in the same
  transaction; the worker emails the tenant's handoff alert list, or else its owners and admins,
  with the reason, the latest six messages and a link to the conversation. A handoff resolved
  before the email goes out is skipped. Staff takeovers don't alert. Crossing 80% of the monthly AI
  budget sends one alert per month. SMTP has no idempotency key, so a crash between sending and
  marking the row done can send an alert twice.
- **Follow-up sequences:** after the AI replies in an active stage (engaged, qualifying, qualified,
  booking, nurture), the next step of the tenant's active sequence is scheduled as a `follow_up`
  row (step 1 after a normal reply, step n+1 after follow-up n; delays count from the message just
  sent). At most one is pending per conversation. A lead message cancels it at ingest; handoff,
  booking or disqualification clears it. When due, the scheduler re-checks opt-out, staff control,
  stage and whether the lead replied, then runs an agent turn with trigger `follow_up`: the prompt
  asks for one short nudge using the step's hint, and quiet hours still apply. The turn marks its
  step used, so a repeated job never nudges twice. If the lead wrote meanwhile, the turn answers
  them instead.
- **WhatsApp follow-ups** outside the 24-hour window are cancelled with a reason: they need an
  approved template, and template sending isn't built yet (risk R5).
- **CRM** (ADR-0021): `CrmAdapter` with a mock and HubSpot (API 2026-09, service key). Connect with
  `POST /v1/integrations/hubspot`. Contacts sync on a new lead, deals on stage changes, meetings on
  booking, cancelling and rescheduling, and notes on handoffs, all through `crm_upsert` outbox rows.
  Migration `0004_crm` adds `leads.crm_deal_id` and `appointments.crm_meeting_id`.
- **Not verified against the live services:** HubSpot calls are tested against fakes built from
  the docs. Still to check with a real account: the exact scope names a service key needs for notes
  and meetings (we request contacts, deals, owners and contact-schema scopes; HubSpot documents
  notes and meetings under the contact scopes), the status and message when a contact with the same
  email already exists during upsert (we handle 409 or a message mentioning a conflict), and the
  status when creating a property that already exists (we check first, and accept 409).
- **Not done:** backfilling leads that existed before HubSpot was connected; other CRMs; editing
  sequences in the UI (Phase 6; the seed creates one); WhatsApp template follow-ups.

## 16. Implementation notes (Phase 6)

- **Dashboard pages** (Next.js client components calling `/v1` through the same-origin rewrite):
  Inbox (`/inbox`, `/inbox/<id>`; the staff alert link lands here), Leads (`/leads`,
  `/leads/<id>`), Analytics (`/dashboard`), Settings (`/settings/<tab>`), Admin (`/admin`, owners
  and admins only) and the onboarding wizard (`/onboarding`).
- **Look and feel:** flat and light, built for people who aren't technical. Tokens live in
  `apps/web/src/app/globals.css` (canvas, primary blue #2563eb, one orange accent, and success,
  warning and destructive, each with a soft variant); components use the token names, never raw
  hex. Plus Jakarta Sans is self-hosted with `next/font`, so the CSP stays `font-src 'self'`.
  Rules: text contrast at least 4.5:1; status is never shown by color alone (badges carry a dot
  and a word, the stage filter has text); Lucide icons, no emoji; transitions 150–200 ms and off
  under `prefers-reduced-motion`; controls at least 36 px high. The reasoning panel names tools in
  plain words ("Checked the calendar") and keeps the raw tool name inside each step's details.
- **Live inbox** (ADR-0014): `GET /v1/events` streams change notices from Postgres NOTIFY triggers.
  The inbox shows a Live / Reconnecting indicator and re-fetches the list and the open thread.
- **Reasoning panel:** `GET /v1/conversations/:id/runs` returns each AI turn with its trigger,
  stage change, confidence, tools (input and result), guardrail flags, cost, latency and the reply
  sent. With `NEXT_PUBLIC_TRACE_URL` set, runs link to the trace viewer.
- **Onboarding:** new workspaces have `organizations.onboarded_at` null; owners and admins are sent
  to the wizard (business, questions, booking hours and calendar, knowledge, test chat). Each step
  saves on Continue. `POST /v1/onboarding/complete` checks the minimum (business profile, at least
  one question, bookable hours), creates a "Website form" lead source and the default follow-up
  sequence if missing, and sets `onboarded_at`. Agents and viewers aren't redirected.
- **Test chat (sandbox):** one hidden lead per user (`leads.is_sandbox`). Replies use the real
  settings and model, but are stored as delivered instead of sent, bookings go to a private mock
  calendar, and nothing is scheduled, alerted or synced to the CRM. Sandbox leads are excluded from
  the inbox, leads table and analytics (the admin AI-turn list shows them, marked "test").
- **Settings API:** `GET /v1/settings`; `PUT /v1/settings/{agent,qualification,booking-rule,follow-ups}`;
  knowledge CRUD under `/v1/settings/knowledge`. Every change is audited.
- **Analytics:** `GET /v1/analytics?days=` computes first-reply times (median, p90, share within
  60 s), the funnel (leads, replied, qualified, booked), handoff reasons, AI cost against the monthly
  budget, leads and bookings per day in the business time zone, and leads by source. Charts are
  plain CSS (no chart library) with a screen-reader table.
- **Not done:** inviting team members from the UI (Better Auth's organization API exists; no page
  yet), assigning handoffs to a person, notification sounds or browser notifications, editing a
  lead's fields by hand, CSV export, and dark mode.

## 17. Implementation notes (Phase 7)

- **Evals:** 42 scenarios (qualify, book, knowledge, handoff, safety, lifecycle). The mock model
  passes 42/42 with 0 universal violations. The 17 rubric checks need a real model and were
  skipped. Real-model scores (added 2026-12-10): see [PROMPTS.md](PROMPTS.md).
- **End-to-end:** Playwright in `tools/e2e`, 5 tests: sign-in redirects and security headers;
  sign-up through onboarding and the test chat; a lead's SMS appearing live, AI reply, takeover,
  staff reply and hand-back; export and erase. They pass against the dev servers, `next start`, and
  the combined `apps/server` process. CI runs them against a freshly built stack.
- **Security pass:**
  - `pnpm audit` is clean, with two overrides for dev-only advisories, and runs in CI.
  - Tenant guards moved from preHandler to preValidation, so an unauthenticated request gets 401
    before its body is validated (no schema leaks).
  - An authorization matrix test covers every `/v1` route as anonymous, as a user without an
    organization and as `agent_viewer`.
  - The web app sends CSP, HSTS (in production), frame-ancestors none, nosniff, Referrer-Policy,
    Permissions-Policy and COOP.
  - API docs are off in production unless `API_DOCS_ENABLED=true`.
  - **Known gap:** the CSP allows inline scripts.
- **GDPR:** lead export (JSON) and erase. See RUNBOOK "Privacy requests" for what erase does not
  reach.
- **Key rotation:** `pnpm keys:rewrap`.
- **Deployment** (ADR-0016): Vercel for web. One container from `Dockerfile` runs
  `apps/server` (API + worker in one process, optional migrate and demo seed at boot), with Redis
  and Postgres 18 on Northflank. `packages/db/sql/production-roles.sql` sets up roles with a
  non-superuser admin (tested on a fresh Postgres 18). The image (445 MB) was built and run locally
  in production mode against the dev Postgres and Redis: it migrated at boot, passed its health
  check and the 5 end-to-end tests, and shut down cleanly on SIGTERM. The SSE client now reconnects by itself after
  error responses, which a browser's EventSource never does, and re-fetches after every reconnect.
- **Load test** (k6 in Docker, `tools/load`): 100 leads text at the same instant, on one laptop with
  local Docker Postgres and Redis.

  | Simulated LLM call | Agent concurrency | Replied | ≤ 60 s | p50  | p95  | max  |
  | ------------------ | ----------------- | ------- | ------ | ---- | ---- | ---- |
  | none (mock)        | 4                 | 100     | 100    | 4 s  | 5 s  | 5 s  |
  | 1.5 s              | 4                 | 100     | 72     | 32 s | 77 s | 80 s |
  | 1.5 s              | 12                | 100     | 100    | 18 s | 27 s | 30 s |
  | 3 s                | 12                | 100     | 100    | 33 s | 51 s | 57 s |

  The webhook accepted all 100 in under 0.25 s (p95). The bottleneck is concurrent AI turns, so
  the default rose from 4 to 12 and the worker's pool now scales with it. These numbers come from a
  laptop, not the free host's smaller CPU, and the 1.5 s and 3 s rows use a simulated model, not a
  real one. Real-model latency was measured later (6-12 s per reply on Gemini's free tier; see
  [PROMPTS.md](PROMPTS.md)).

- **Not done:**
  - Nothing has been deployed to Vercel or Northflank (that needs your accounts).
  - Northflank's Postgres version offering is unverified.
  - The CSP still allows inline scripts.
  - Erase does not reach the CRM, the calendar or the provider logs.

## 18. Implementation notes (Phase 8)

- **Real models:** see [PROMPTS.md](PROMPTS.md) for scores, latency, free-tier limits and the bugs
  only a real model found. Prompt 1.0.1 adds today's date; tools now report disqualifying answers
  and refuse to book a time offered in the same turn.
- **Sample history:** `pnpm db:seed:demo` (`packages/db/src/demo-history.ts`) adds about 30 days of
  made-up leads to Acme Realty, so a fresh install has a populated inbox and analytics page. It's
  deterministic, idempotent, and marks every lead with an `@sample.invalid` email. Bookings respect
  the calendar's no-overlap constraint; past appointments are completed or no-shows. The data is
  for demos and screenshots only; measured results come from evals and the load test.
- **Portfolio docs:** README with diagram, measured results and screenshots; a five-minute
  [demo script](DEMO.md); `pnpm --filter @repo/e2e screenshots` regenerates the screenshots.
