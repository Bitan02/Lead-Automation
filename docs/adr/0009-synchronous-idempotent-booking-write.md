# ADR-0009: Synchronous, idempotent booking write

- Status: Accepted
- Date: 2026-12-09

## Context

Rule 3 sends external side effects through the outbox, but the agent must not tell a lead 'you're booked' before the calendar confirms.

## Decision

book_appointment writes a pending appointment (unique idempotency key, no-overlap EXCLUDE constraint), re-checks free/busy, then calls the calendar provider synchronously with an event id derived from the appointment id. A reconciler repairs rows left pending.

## Consequences

A documented exception to rule 3; double bookings are prevented at three layers.

## Note (Phase 3)

The event id derives from the booking's **idempotency key** (conversation + slot start, sha256 hex),
not the appointment id. The booking runs inside the agent turn's transaction (ADR-0019); if the
turn rolls back after the calendar write, the appointment id is gone but the idempotency key is
not. Before the live free/busy re-check, `book_appointment` looks up that event id
(`CalendarAdapter.findEvent`): finding it means this is a retry of our own booking, so it confirms
instead of reporting a conflict. The pending-row reconciler is still to come (Phase 4).
