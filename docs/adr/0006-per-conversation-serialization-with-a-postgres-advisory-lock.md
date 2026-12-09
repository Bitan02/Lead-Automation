# ADR-0006: Per-conversation serialization with a Postgres advisory lock

- Status: Accepted (implemented in Phase 2/3)
- Date: 2026-12-09

## Context

Two inbound messages from one lead must never trigger two parallel agent runs.

## Decision

Agent jobs are deduplicated and debounced (3 s) in BullMQ; the worker takes pg_try_advisory_xact_lock on the conversation and processes all unprocessed inbound messages in one run.

## Consequences

No BullMQ Pro dependency; correct even if Redis loses state; merges message bursts into one LLM call.

## Note (Phase 3)

The lock is `pg_try_advisory_xact_lock(hashtextextended(conversation_id, 42))`, held for the whole
turn (ADR-0019). A run that finds it taken throws a retryable error and BullMQ retries after about
2 s. Inbound messages that arrive while a run is thinking are not marked processed by it; after
commit the runner enqueues another (debounced) run for them.
