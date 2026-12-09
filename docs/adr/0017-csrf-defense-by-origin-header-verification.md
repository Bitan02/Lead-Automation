# ADR-0017: CSRF defense by Origin header verification

- Status: Accepted
- Date: 2026-12-09

## Context

Dashboard requests use cookie sessions, so state-changing endpoints need CSRF protection.

## Decision

Reject non-GET requests whose Origin (or Referer) is not the dashboard origin. Cookies are SameSite=Lax and httpOnly. Webhooks (signature-verified, no cookies) are exempt; Better Auth applies its own origin check on /api/auth. Replaces the double-submit token in the Phase 0 plan.

## Consequences

No token plumbing in the client. Tested in the API integration suite.
