import { FatalError } from "../errors";
import { request, type Fetch } from "../http";
import type { CrmAdapter, CrmContactInput, CrmMeetingInput, CrmStage } from "./types";

/**
 * HubSpot CRM, date-versioned API 2026-09 (docs checked 2026-12-09). Auth is a service key
 * (Bearer `pat-…`) created in the customer's HubSpot account under Development > Keys; legacy
 * private apps can no longer be created since 2026-10-26.
 */
export const HUBSPOT_API = "https://api.hubapi.com";
const V = "2026-09";

/** Our contact identity: a custom unique contact property created at connect time. */
export const HUBSPOT_ID_PROPERTY = "lead_automation_id";

/** Default association type ids (HubSpot-defined), from the associations guide. */
const ASSOC = { dealToContact: 3, meetingToContact: 200, noteToContact: 202 } as const;

/** Scopes the service key needs. */
export const HUBSPOT_SCOPES = [
  "crm.objects.contacts.read",
  "crm.objects.contacts.write",
  "crm.objects.deals.read",
  "crm.objects.deals.write",
  "crm.schemas.contacts.write",
  "crm.objects.owners.read",
] as const;

export interface HubspotOptions {
  token: string;
  /** Our stages -> HubSpot deal stage ids in `pipelineId`. */
  stageIds: Record<CrmStage, string>;
  pipelineId: string;
  /** Owner shown on meetings (HubSpot requires one for meetings). */
  ownerId?: string;
  fetch?: Fetch;
  baseUrl?: string;
}

interface HsError {
  category?: string;
  message?: string;
}

type Call = { token: string; fetch?: Fetch; baseUrl?: string };

async function hs<T>(
  o: Call,
  method: string,
  path: string,
  a: { body?: unknown; idempotent: boolean; allow?: number[] },
): Promise<{ status: number; json: T & HsError }> {
  const res = await request(
    o.fetch ?? fetch,
    `${o.baseUrl ?? HUBSPOT_API}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${o.token}`,
        ...(a.body ? { "content-type": "application/json" } : {}),
      },
      body: a.body ? JSON.stringify(a.body) : undefined,
    },
    { provider: "hubspot", idempotent: a.idempotent, allow: [401, 403, ...(a.allow ?? [])] },
  );
  const json = ((await res.json().catch(() => ({}))) ?? {}) as T & HsError;
  if (res.status === 401) throw new HubspotAuthError("HubSpot rejected the service key (revoked or expired)");
  if (res.status === 403)
    throw new HubspotAuthError(
      `HubSpot denied access: ${json.message ?? "missing scope"} (needs ${HUBSPOT_SCOPES.join(", ")})`,
    );
  return { status: res.status, json };
}

/** The key is invalid or lacks scopes: the connection needs the owner's attention. */
export class HubspotAuthError extends FatalError {}

const assoc = (id: string, typeId: number) => ({
  to: { id },
  types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: typeId }],
});

/** Validates a service key and returns the portal id (GET /account-info/2026-09/details). */
export async function hubspotAccount(o: Call): Promise<{ portalId: number; timeZone?: string }> {
  const r = await hs<{ portalId: number; timeZone?: string }>(o, "GET", `/account-info/${V}/details`, {
    idempotent: true,
  });
  if (!r.json.portalId) throw new FatalError("HubSpot did not return an account id");
  return { portalId: r.json.portalId, timeZone: r.json.timeZone };
}

/** Deal pipelines with their stages (GET /crm/pipelines/2026-09/deals). */
export async function hubspotDealPipelines(o: Call) {
  const r = await hs<{
    results?: Array<{
      id: string;
      label: string;
      displayOrder?: number;
      stages: Array<{
        id: string;
        label: string;
        displayOrder?: number;
        metadata?: { isClosed?: string; probability?: string };
      }>;
    }>;
  }>(o, "GET", `/crm/pipelines/${V}/deals`, { idempotent: true });
  return r.json.results ?? [];
}

/** Owners (users) who can own records (GET /crm/owners/2026-09). */
export async function hubspotOwners(o: Call) {
  const r = await hs<{
    results?: Array<{ id: string; email?: string; firstName?: string; lastName?: string }>;
  }>(o, "GET", `/crm/owners/${V}?limit=100`, { idempotent: true });
  return r.json.results ?? [];
}

/** Creates our unique contact property if it doesn't exist yet. */
export async function hubspotEnsureIdProperty(o: Call): Promise<void> {
  const existing = await hs(o, "GET", `/crm/properties/${V}/contacts/${HUBSPOT_ID_PROPERTY}`, {
    idempotent: true,
    allow: [404],
  });
  if (existing.status !== 404) return;
  await hs(o, "POST", `/crm/properties/${V}/contacts`, {
    idempotent: true,
    allow: [409], // created concurrently
    body: {
      name: HUBSPOT_ID_PROPERTY,
      label: "Lead Automation ID",
      description: "Set by the lead response assistant. Do not edit.",
      type: "string",
      fieldType: "text",
      groupName: "contactinformation",
      hasUniqueValue: true,
    },
  });
}

/**
 * Picks stage ids for our stages from a pipeline by label first ("Qualified to buy", "Appointment
 * scheduled", "Closed lost" in HubSpot's default pipeline), else by position: the first open stage
 * for "qualified", the second for "booked", the closed stage with 0% probability for "lost".
 */
export function mapStages(
  stages: Array<{
    id: string;
    label: string;
    displayOrder?: number;
    metadata?: { isClosed?: string; probability?: string };
  }>,
): Record<CrmStage, string> | null {
  const sorted = [...stages].sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));
  const open = sorted.filter((s) => s.metadata?.isClosed !== "true");
  const closed = sorted.filter((s) => s.metadata?.isClosed === "true");
  const byLabel = (re: RegExp) => sorted.find((s) => re.test(s.label));
  const lost =
    byLabel(/closed lost|lost/i) ?? closed.find((s) => s.metadata?.probability === "0") ?? closed.at(-1);
  const booked = byLabel(/appointment|meeting/i) ?? open[1] ?? open[0];
  const qualified = byLabel(/qualified/i) ?? open[0];
  if (!lost || !booked || !qualified) return null;
  return { qualified: qualified.id, booked: booked.id, lost: lost.id };
}

export class HubspotCrm implements CrmAdapter {
  readonly name = "hubspot";
  constructor(private readonly o: HubspotOptions) {}

  async upsertContact(c: CrmContactInput): Promise<{ contactId: string }> {
    const properties: Record<string, string> = { ...c.properties };
    if (c.email) properties.email = c.email;
    if (c.phone) properties.phone = c.phone;
    if (c.firstName) properties.firstname = c.firstName;
    if (c.lastName) properties.lastname = c.lastName;

    if (c.contactId) {
      const r = await hs<{ id?: string }>(
        this.o,
        "PATCH",
        `/crm/objects/${V}/contacts/${encodeURIComponent(c.contactId)}`,
        {
          idempotent: true,
          allow: [404],
          body: { properties },
        },
      );
      if (r.status !== 404) return { contactId: c.contactId };
      // Deleted or merged away in HubSpot: fall through and upsert again.
    }

    const up = await hs<{ results?: Array<{ id: string }> }>(
      this.o,
      "POST",
      `/crm/objects/${V}/contacts/batch/upsert`,
      {
        idempotent: true,
        allow: [400, 409],
        body: { inputs: [{ id: c.externalId, idProperty: HUBSPOT_ID_PROPERTY, properties }] },
      },
    );
    const id = up.json.results?.[0]?.id;
    if (id) return { contactId: id };

    // A contact with this email already exists in HubSpot (created by the business): adopt it.
    if (c.email && (up.status === 409 || /exist|conflict|unique/i.test(up.json.message ?? ""))) {
      const r = await hs<{ id?: string }>(
        this.o,
        "PATCH",
        `/crm/objects/${V}/contacts/${encodeURIComponent(c.email)}?idProperty=email`,
        { idempotent: true, body: { properties: { ...properties, [HUBSPOT_ID_PROPERTY]: c.externalId } } },
      );
      if (r.json.id) return { contactId: r.json.id };
    }
    throw new FatalError(
      `hubspot: contact upsert failed: ${up.status} ${up.json.category ?? ""} ${up.json.message ?? ""}`.trim(),
    );
  }

  async upsertDeal(d: { contactId: string; dealId?: string | null; name: string; stage: CrmStage }) {
    const properties = { dealname: d.name, pipeline: this.o.pipelineId, dealstage: this.o.stageIds[d.stage] };
    if (d.dealId) {
      const r = await hs(this.o, "PATCH", `/crm/objects/${V}/0-3/${encodeURIComponent(d.dealId)}`, {
        idempotent: true,
        allow: [404],
        body: { properties: { dealstage: properties.dealstage } },
      });
      if (r.status !== 404) return { dealId: d.dealId };
    }
    // Not idempotent at HubSpot: a timeout leaves an unknown outcome (retried by the job; a rare
    // duplicate deal is possible and visible to staff).
    const r = await hs<{ id?: string }>(this.o, "POST", `/crm/objects/${V}/0-3`, {
      idempotent: false,
      body: { properties, associations: [assoc(d.contactId, ASSOC.dealToContact)] },
    });
    if (!r.json.id) throw new FatalError("hubspot: deal create returned no id");
    return { dealId: r.json.id };
  }

  async addNote(n: { contactId: string; body: string; at: Date }) {
    const r = await hs<{ id?: string }>(this.o, "POST", `/crm/objects/${V}/notes`, {
      idempotent: false,
      body: {
        properties: { hs_note_body: n.body.slice(0, 65_000), hs_timestamp: n.at.toISOString() },
        associations: [assoc(n.contactId, ASSOC.noteToContact)],
      },
    });
    if (!r.json.id) throw new FatalError("hubspot: note create returned no id");
    return { noteId: r.json.id };
  }

  async upsertMeeting(m: CrmMeetingInput) {
    const properties: Record<string, string> = {
      hs_timestamp: m.start.toISOString(),
      hs_meeting_title: m.title,
      hs_meeting_start_time: m.start.toISOString(),
      hs_meeting_end_time: m.end.toISOString(),
      hs_meeting_outcome: m.outcome,
      ...(m.body ? { hs_meeting_body: m.body } : {}),
      ...(this.o.ownerId ? { hubspot_owner_id: this.o.ownerId } : {}),
    };
    if (m.meetingId) {
      const r = await hs(this.o, "PATCH", `/crm/objects/${V}/meetings/${encodeURIComponent(m.meetingId)}`, {
        idempotent: true,
        allow: [404],
        body: { properties },
      });
      if (r.status !== 404) return { meetingId: m.meetingId };
    }
    if (!this.o.ownerId)
      throw new FatalError("hubspot: meetings need an owner; reconnect HubSpot to pick one");
    const r = await hs<{ id?: string }>(this.o, "POST", `/crm/objects/${V}/meetings`, {
      idempotent: false,
      body: { properties, associations: [assoc(m.contactId, ASSOC.meetingToContact)] },
    });
    if (!r.json.id) throw new FatalError("hubspot: meeting create returned no id");
    return { meetingId: r.json.id };
  }
}
