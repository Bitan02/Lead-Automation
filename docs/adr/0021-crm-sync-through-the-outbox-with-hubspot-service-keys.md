# ADR-0021: CRM sync runs through the outbox; HubSpot connects with a service key

- Status: Accepted (implemented in Phase 5)
- Date: 2026-12-09

## Context

Leads, stage changes, bookings and handoffs should show up in the tenant's CRM (HubSpot first).
The CRM is a mirror, not the source of truth: a slow or failing CRM must never delay a reply to a
lead or roll back a booking. HubSpot's API facts that shape the design (docs checked 2026-12-09):

- Legacy private apps can no longer be created (since 2026-10-26). Account owners create a
  **service key** (Development → Keys → Service keys), a scoped Bearer token. Limits match privately
  distributed apps: 100 requests per 10 s on Free/Starter, 190 on Pro/Enterprise.
- The API is date-versioned (`/crm/objects/2026-09/...`). Contacts support batch **upsert** by a
  unique property; deals, notes and meetings do not, and there is no idempotency key.
- Meetings require `hubspot_owner_id`.

## Decision

- **Outbox, not inline.** Changes write a `crm_upsert` outbox row in the same transaction as the
  change (`queueCrmSync`), only when the tenant has a connected CRM. The idempotency key names the
  change (`crm:lead:<id>:<stage>`, `crm:appt:<id>:<status>`, `crm:handoff:<id>`), so the same change
  queued twice syncs once. The relay routes these rows to the dispatch queue.
- **The worker reads current state.** The payload only names what changed; the processor loads
  the lead, appointment and handoff as they are now. Late or repeated rows are harmless.
- **Stable identity.** We create a unique contact property `lead_automation_id` at connect time and
  upsert contacts by our lead id. If HubSpot already has a contact with that email (made by the
  business), we adopt it and stamp our id on it.
- **Ids saved step by step.** Contact, deal and meeting ids are saved right after each call, so a
  retry updates instead of creating again. Notes are append-only.
- **Stage mapping at connect time.** Our stages qualified/booked/lost map to stage ids in one deal
  pipeline, chosen by label (HubSpot's default pipeline) or by position for custom pipelines, and
  stored in the integration config. Earlier stages create only the contact.
- **Credential failures stop the sync.** A 401/403 marks the integration `error`; nothing more is
  queued until the owner reconnects. 429 and 5xx retry with backoff; the last attempt marks the row
  dead (visible in the dead-letter list, replayable).

## Consequences

- Replies and bookings never wait for HubSpot.
- A timeout during a create (deal, meeting, note) can leave a duplicate in HubSpot, because HubSpot
  has no idempotency key. It is rare and visible to staff; we accept it rather than adding a
  search-before-create round trip to every call.
- One CRM connection per tenant. Leads that existed before connecting are not backfilled; they sync
  at their next change.
- Other CRMs implement `CrmAdapter` (four methods) and a connect route.
