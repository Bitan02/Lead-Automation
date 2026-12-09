# ADR-0015: Mock adapters for every provider

- Status: Accepted (implemented from Phase 2)
- Date: 2026-12-09

## Context

The whole system must run locally and in CI with zero API keys.

## Decision

Each provider interface has an in-process mock selected by env var (MESSAGING_PROVIDER=mock, ...). Email can also go to Mailpit.

## Consequences

E2E tests can assert on what would have been sent.

## Implementation notes (Phase 2)

The mock messaging adapter writes what it "sent" to the `mock_messages` table (RLS like every
tenant table), so tests, the simulator and the API all see the same thing. It reproduces each
failure mode real providers have (`failNext("retryable" | "unknown_sent" | "unknown_not_sent" |
"fatal")`, or `[mock:fatal]` / `[mock:retry]` in a message body). Simulated inbound messages go
through `POST /webhooks/mock/inbound`, the same store-then-ingest path as real webhooks.
