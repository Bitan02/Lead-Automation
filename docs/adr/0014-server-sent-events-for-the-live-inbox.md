# ADR-0014: Server-Sent Events for the live inbox

- Status: Accepted (implemented in Phase 6)
- Date: 2026-12-09

## Context

The inbox needs live updates; traffic is one-way.

## Decision

SSE from the API fed by Redis pub/sub.

## Consequences

Works through proxies; simpler than WebSockets.
