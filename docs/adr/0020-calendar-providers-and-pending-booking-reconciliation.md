# ADR-0020: Calendar providers, and pending bookings are reconciled

- Status: Accepted (implemented in Phase 4)
- Date: 2026-12-09

## Context

Tenants connect either Google Calendar (we compute availability from working hours minus busy
time) or Cal.com (availability, notice and buffers already live in a Cal.com event type). The two
differ in ways that matter for booking safety:

|                      | Google Calendar                                   | Cal.com API v2                                                |
| -------------------- | ------------------------------------------------- | ------------------------------------------------------------- |
| Availability         | `freeBusy` (busy intervals)                       | `GET /v2/slots` (bookable starts)                             |
| Create idempotency   | Client-supplied event id; a duplicate returns 409 | None documented                                               |
| Find our booking     | `events.get` by our id                            | List bookings in the time window, match `metadata.ourEventId` |
| Change notifications | Not used                                          | Webhooks: created, rescheduled, cancelled                     |

Booking stays synchronous inside the agent turn (ADR-0009, D7).

## Decision

- **One adapter interface.** `CalendarAdapter` gains an optional `availableSlots()`. When an adapter
  has it (Cal.com), the slot engine uses those starts as candidates instead of working hours, still
  applying notice, horizon and our own appointments. The live re-check before booking asks the same
  source: busy time for Google, "is this start still offered" for Cal.com.
- **Per-tenant resolution.** The agent resolves the calendar from the tenant's integration row.
  Adapters are cached per row version. A row in `error` (for example a revoked Google token, which
  the adapter reports and the worker records) yields an adapter whose every call explains the
  problem, so the agent hands off rather than inventing times.
- **Credentials.** The Google refresh token and the Cal.com API key and webhook secret are stored
  with envelope encryption bound to the integration id. They never leave the API. Google OAuth runs
  through the web origin so the session cookie applies, with an HMAC-signed `state` bound to a
  short-lived cookie nonce. Disconnecting revokes the Google token or deletes the Cal.com webhook.
- **Unknown outcomes are held, then reconciled** (as ADR-0018 does for messages). A create that may
  or may not have happened (a Cal.com timeout) leaves the appointment `pending`. That holds the time
  through the no-overlap constraint. The agent tells the lead it is confirming. A worker reconciler
  looks the booking up by our id after 2 minutes. If found, it confirms, schedules reminders and
  texts the lead. If still missing after 15 minutes, it releases the time and texts the lead. A
  Cal.com `BOOKING_CREATED` webhook carrying our id confirms it sooner.
- **Cal.com changes flow back.** Cancellations and reschedules made in Cal.com update our
  appointment and its reminders. Bookings made directly in Cal.com are ignored, because Cal.com
  already stops offering those times.

## Consequences

- A Google booking can't be duplicated (same id), and a retry after a rollback finds its own event.
- A Cal.com booking can, in principle, be duplicated if the reconciler misses a booking that Cal.com
  lists late. The 15-minute grace period makes this unlikely, not impossible. A duplicate shows up as
  two bookings in Cal.com, both visible to staff.
- Google Calendar scopes (`calendar.freebusy`, `calendar.events.owned`) need Google's app
  verification before tenants outside the test-user list can connect (risk R7). Cal.com needs none.
- Microsoft 365 is not implemented. It would be a third adapter behind the same interface.
