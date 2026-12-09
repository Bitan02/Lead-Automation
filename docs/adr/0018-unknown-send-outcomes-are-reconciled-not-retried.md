# ADR-0018: Unknown send outcomes are reconciled, not retried blindly

- Status: Accepted (implemented in Phase 2)
- Date: 2026-12-09

## Context

A send can fail in a way that leaves us not knowing whether the provider accepted the message: a
timeout after the request went out, a connection reset, an ambiguous 5xx. Twilio has no
idempotency key, so a plain retry can text a lead twice. Resend dedupes by `Idempotency-Key` for
24 hours, so for email a retry is always safe.

## Decision

Adapters raise one of three errors:

- `RetryableError`: definitely not sent (429, 503, connection refused). Message goes back to
  `queued`; BullMQ retries with full-jitter backoff (honouring `Retry-After`).
- `UnknownOutcomeError`: may have been sent. Message goes to `unknown`.
- `FatalError`: will never succeed (invalid number, 4xx). Message `failed`, outbox row `dead`, job
  in the failed set (the DLQ).

Dispatch marks the message `sending` and commits before calling the provider, so a crash mid-call
leaves the same evidence as an unknown outcome. On the next attempt for a message in `sending` or
`unknown`, dispatch asks the adapter `lookupSent()` (Twilio: recent messages To/From, matched on
body and time). Found: record it, done. Not found: wait out a 30 s grace period (provider lists
lag), then send again. Adapters with `idempotentSends` (Resend) skip all this and just retry. If
the last attempt still ends unknown, the message stays `unknown` for staff rather than risk a
duplicate.

## Consequences

- A duplicate SMS needs a crash or timeout, then the provider list missing the message for 30 s.
  Rare and visible (risk R3).
- Each adapter declares `idempotentSends`; a new provider must implement `lookupSent` or accept
  the duplicate risk explicitly.
