# ADR-0016: Free hosting

- Status: Proposed (decided in Phase 7)
- Date: 2026-12-09

## Context

The owner wants to host for free for now. Free tiers that sleep break the 60-second reply promise, and BullMQ polling can exhaust Upstash's free command quota.

## Decision

Lead option: one Oracle Cloud Always Free ARM VM running the Docker Compose stack. Fallback: Vercel (web) + Neon (Postgres 18) + a small always-on container running api and worker in one process. The code exports startApi() and startWorker() so a single-process mode is trivial.

## Consequences

Final choice and config in Phase 7.
