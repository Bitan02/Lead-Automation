# ADR-0019: One database transaction per agent turn

- Status: Accepted (implemented in Phase 3)
- Date: 2026-12-09

## Context

An agent turn reads the conversation, calls the LLM one or more times, runs tools that write
(lead fields, offered slots, appointments), and finally queues the reply. Two shapes were possible:

1. **One transaction for the whole turn**, holding the per-conversation advisory lock
   (`pg_try_advisory_xact_lock`) from start to commit.
2. **Split:** read, release the connection, call the LLM, then reopen a transaction and apply the
   result with an optimistic version check (retrying the turn on conflict).

## Decision

Option 1. `runAgentTurn` does everything inside one `withTenant` transaction. The advisory lock is
released automatically at commit or rollback. The reply goes into the outbox in the same
transaction, so a reply exists only if the whole turn (state change, tool writes, usage) commits.

## Consequences

- Simple and atomic: no half-applied turns, no hand-written compensation for tool writes, and the
  lock cannot leak.
- **A pooled connection is held for the length of the LLM calls** (typically 1–10 s). The agent
  queue's concurrency (`AGENT_CONCURRENCY`) must stay below the database pool size so
  agent runs cannot starve the other queues. Phase 7's load test showed the original default of 4
  answered only 72 of 100 simultaneous leads within 60 s at ~1.5 s per LLM call, so the default is
  now 12 and the worker pool is sized `AGENT_CONCURRENCY + 6`. If throughput ever needs more than
  the database's connection limit allows, move to option 2.
- External side effects inside the turn must be idempotent across a rollback and retry. The only
  one today is the calendar write: its event id derives from the booking's idempotency key and the
  tool looks it up before the live re-check (see ADR-0009).
- Staff actions take the conversation row lock (`SELECT … FOR UPDATE`); the turn re-reads
  `control` under that lock just before writing, so a takeover during the LLM call discards the
  AI reply.
