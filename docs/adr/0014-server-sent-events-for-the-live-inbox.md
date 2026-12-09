# ADR-0014: Server-Sent Events for the live inbox, fed by Postgres NOTIFY

- Status: Accepted (implemented in Phase 6; the event source changed from the original plan)
- Date: 2026-12-09

## Context

The inbox needs live updates when a lead writes, the AI replies, a message's delivery status
changes, or a conversation is handed to staff. Traffic is one-way (server to browser). The writers
are spread over the API (staff replies, takeovers) and the worker (ingest, agent turns, dispatch,
status callbacks).

## Decision

- **Transport:** Server-Sent Events at `GET /v1/events`, authenticated by the session cookie and
  scoped to the active organization. Each event is `event: change` with
  `{conversationId, kinds}`; the browser re-fetches what it shows. Events within 150 ms are
  coalesced, a `: ping` comment goes out every 20 s, and `retry: 3000` sets the reconnect delay.
- **Source:** Postgres triggers on `conversations`, `messages`, `agent_runs` and `handoffs` call
  `pg_notify('inbox_events', {o, c, k})`. Each API process holds one `LISTEN` connection
  (`InboxHub`) and fans out to its subscribers by organization.

The original plan named Redis pub/sub. We changed it because NOTIFY is delivered only when the
transaction commits (no "ghost" updates for rolled-back work), covers every writer without each one
remembering to publish, and the outbox relay already uses `LISTEN`.

## Consequences

- Events carry ids only, never message content, so a missed or duplicated event is harmless: the
  client re-fetches.
- `LISTEN` needs a direct or session-mode database connection; it does not work through a
  transaction-mode pooler (e.g. PgBouncer in transaction mode, Supabase's port 6543). Deployment
  (Phase 7) must give the API one such connection.
- NOTIFY payloads are limited to 8 KB; ours are under 200 bytes.
- SSE works through the Next.js rewrite in development and through ordinary HTTP proxies, provided
  they don't buffer (`x-accel-buffering: no` is set for nginx).
