# ADR-0006: Per-conversation serialization with a Postgres advisory lock

- Status: Accepted (implemented in Phase 2/3)
- Date: 2026-12-09

## Context

Two inbound messages from one lead must never trigger two parallel agent runs.

## Decision

Agent jobs are deduplicated and debounced (3 s) in BullMQ; the worker takes pg_try_advisory_xact_lock on the conversation and processes all unprocessed inbound messages in one run.

## Consequences

No BullMQ Pro dependency; correct even if Redis loses state; merges message bursts into one LLM call.
