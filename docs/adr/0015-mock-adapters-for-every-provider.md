# ADR-0015: Mock adapters for every provider

- Status: Accepted (implemented from Phase 2)
- Date: 2026-12-09

## Context

The whole system must run locally and in CI with zero API keys.

## Decision

Each provider interface has an in-process mock selected by env var (MESSAGING_PROVIDER=mock, ...). Email can also go to Mailpit.

## Consequences

E2E tests can assert on what would have been sent.
