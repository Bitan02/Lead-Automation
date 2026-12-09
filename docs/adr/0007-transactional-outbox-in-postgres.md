# ADR-0007: Transactional outbox in Postgres

- Status: Accepted (implemented in Phase 2)
- Date: 2026-12-09

## Context

Messages, CRM writes and calendar writes must happen exactly when the state change commits.

## Decision

An outbox table written in the same transaction; a relay claims rows with FOR UPDATE SKIP LOCKED (woken by LISTEN/NOTIFY) and enqueues BullMQ jobs with jobId = outbox id.

## Consequences

No extra infrastructure. Delivery is at-least-once, so every consumer is idempotent.
