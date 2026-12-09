# ADR-0008: Scheduled work lives in Postgres

- Status: Accepted (implemented in Phase 4/5)
- Date: 2026-12-09

## Context

Follow-ups and reminders must be cancellable when a lead replies, visible in the UI, and survive Redis loss.

## Decision

scheduled_jobs table plus a 30-second sweeper that enqueues due jobs. BullMQ only runs work that is due.

## Consequences

Up to ~30 s scheduling jitter, which is fine for reminders and follow-ups.
