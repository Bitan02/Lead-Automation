# ADR-0007: Transactional outbox in Postgres

- Status: Accepted (implemented in Phase 2)
- Date: 2026-12-09

## Context

Messages, CRM writes and calendar writes must happen exactly when the state change commits.

## Decision

An outbox table written in the same transaction; a relay claims rows with FOR UPDATE SKIP LOCKED (woken by LISTEN/NOTIFY) and enqueues BullMQ jobs with jobId = outbox id.

## Consequences

No extra infrastructure. Delivery is at-least-once, so every consumer is idempotent.

## Implementation notes (Phase 2)

- `queueOutboundMessage()` (packages/db) writes the message and the outbox row in the caller's
  transaction and calls `pg_notify('outbox')`, which Postgres delivers only on commit.
- The relay enqueues before its claim commits. A crash in between leaves the row `pending`; the
  next pass enqueues the same job id again, which BullMQ ignores.
- A sweeper re-enqueues outbox rows stuck in `dispatched` for 5 minutes and webhook events stuck
  in `received` for 1 minute (lost jobs after a Redis restart without persistence).
