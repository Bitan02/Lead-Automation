# ADR-0012: Luxon for time zones

- Status: Accepted (used from Phase 4)
- Date: 2026-12-09

## Context

Slot calculation must be correct across DST changes and lead/business zone differences.

## Decision

Store UTC everywhere; compute with Luxon using IANA zone names; always show times in the lead's zone with the zone named.

## Consequences

Temporal can replace Luxon once it ships unflagged in Node.
