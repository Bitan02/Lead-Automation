# ADR-0009: Synchronous, idempotent booking write

- Status: Accepted
- Date: 2026-12-09

## Context

Rule 3 sends external side effects through the outbox, but the agent must not tell a lead 'you're booked' before the calendar confirms.

## Decision

book_appointment writes a pending appointment (unique idempotency key, no-overlap EXCLUDE constraint), re-checks free/busy, then calls the calendar provider synchronously with an event id derived from the appointment id. A reconciler repairs rows left pending.

## Consequences

A documented exception to rule 3; double bookings are prevented at three layers.
