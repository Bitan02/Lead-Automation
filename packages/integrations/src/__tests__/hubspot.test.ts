import { describe, expect, it } from "vitest";
import { HubspotAuthError, HubspotCrm, hubspotEnsureIdProperty, mapStages } from "../crm/hubspot";

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  auth?: string;
}

function fake(handler: (c: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(String(input));
    const c: Call = {
      method: init.method ?? "GET",
      path: u.pathname + u.search,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
      auth: (init.headers as Record<string, string>).authorization,
    };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, fetch: f };
}

const stageIds = { qualified: "qualifiedtobuy", booked: "appointmentscheduled", lost: "closedlost" };
const crm = (f: typeof fetch, ownerId?: string) =>
  new HubspotCrm({ token: "pat-na1-x", stageIds, pipelineId: "default", ownerId, fetch: f });

describe("HubspotCrm", () => {
  it("upserts a new contact by our unique id property", async () => {
    const f = fake(() => Response.json({ status: "COMPLETE", results: [{ id: "501", new: true }] }));
    const r = await crm(f.fetch).upsertContact({
      externalId: "lead-1",
      email: "dana@x.test",
      phone: "+15125550100",
      firstName: "Dana",
    });
    expect(r).toEqual({ contactId: "501" });
    expect(f.calls[0]).toMatchObject({
      method: "POST",
      path: "/crm/objects/2026-09/contacts/batch/upsert",
      auth: "Bearer pat-na1-x",
    });
    expect(f.calls[0]!.body).toEqual({
      inputs: [
        {
          id: "lead-1",
          idProperty: "lead_automation_id",
          properties: { email: "dana@x.test", phone: "+15125550100", firstname: "Dana" },
        },
      ],
    });
  });

  it("adopts an existing HubSpot contact with the same email", async () => {
    const f = fake((c) =>
      c.path.includes("batch/upsert")
        ? Response.json(
            { status: "error", category: "CONFLICT", message: "Contact already exists. Existing ID: 77" },
            { status: 409 },
          )
        : Response.json({ id: "77" }),
    );
    expect(await crm(f.fetch).upsertContact({ externalId: "lead-2", email: "pat@x.test" })).toEqual({
      contactId: "77",
    });
    expect(f.calls[1]).toMatchObject({
      method: "PATCH",
      path: "/crm/objects/2026-09/contacts/pat%40x.test?idProperty=email",
    });
    expect(f.calls[1]!.body).toEqual({ properties: { email: "pat@x.test", lead_automation_id: "lead-2" } });
  });

  it("updates a known contact by id, and re-upserts if it was deleted in HubSpot", async () => {
    let n = 0;
    const f = fake((c) =>
      c.method === "PATCH"
        ? n++
          ? Response.json({ id: "9" })
          : Response.json({}, { status: 404 })
        : Response.json({ results: [{ id: "10" }] }),
    );
    expect(await crm(f.fetch).upsertContact({ externalId: "l", contactId: "9", phone: "+1" })).toEqual({
      contactId: "10",
    });
    expect(await crm(f.fetch).upsertContact({ externalId: "l", contactId: "9", phone: "+1" })).toEqual({
      contactId: "9",
    });
  });

  it("creates a deal associated with the contact, then moves its stage", async () => {
    const f = fake((c) => (c.method === "POST" ? Response.json({ id: "d1" }) : Response.json({ id: "d1" })));
    const h = crm(f.fetch);
    expect(await h.upsertDeal({ contactId: "501", name: "Dana - buy Austin", stage: "qualified" })).toEqual({
      dealId: "d1",
    });
    expect(f.calls[0]).toMatchObject({ method: "POST", path: "/crm/objects/2026-09/0-3" });
    expect(f.calls[0]!.body).toEqual({
      properties: { dealname: "Dana - buy Austin", pipeline: "default", dealstage: "qualifiedtobuy" },
      associations: [
        { to: { id: "501" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 3 }] },
      ],
    });
    await h.upsertDeal({ contactId: "501", dealId: "d1", name: "x", stage: "booked" });
    expect(f.calls[1]).toMatchObject({
      method: "PATCH",
      path: "/crm/objects/2026-09/0-3/d1",
      body: { properties: { dealstage: "appointmentscheduled" } },
    });
  });

  it("notes and meetings use the documented association types; meetings carry the owner", async () => {
    const f = fake(() => Response.json({ id: "x1" }));
    const h = crm(f.fetch, "41629779");
    await h.addNote({ contactId: "501", body: "hello", at: new Date("2026-12-10T10:00:00Z") });
    await h.upsertMeeting({
      contactId: "501",
      title: "Call",
      start: new Date("2026-12-15T16:00:00Z"),
      end: new Date("2026-12-15T16:30:00Z"),
      outcome: "SCHEDULED",
    });
    expect(f.calls[0]!.body).toMatchObject({
      properties: { hs_note_body: "hello", hs_timestamp: "2026-12-10T10:00:00.000Z" },
      associations: [{ types: [{ associationTypeId: 202 }] }],
    });
    expect(f.calls[1]).toMatchObject({ path: "/crm/objects/2026-09/meetings" });
    expect(f.calls[1]!.body).toMatchObject({
      properties: {
        hs_meeting_title: "Call",
        hs_meeting_outcome: "SCHEDULED",
        hubspot_owner_id: "41629779",
        hs_timestamp: "2026-12-15T16:00:00.000Z",
      },
      associations: [{ types: [{ associationTypeId: 200 }] }],
    });
  });

  it("a rejected key is an auth error; rate limits retry", async () => {
    await expect(
      crm(fake(() => Response.json({ message: "bad" }, { status: 401 })).fetch).upsertContact({
        externalId: "a",
      }),
    ).rejects.toBeInstanceOf(HubspotAuthError);
    await expect(
      crm(
        fake(() =>
          Response.json(
            { status: "error", errorType: "RATE_LIMIT", policyName: "SECONDLY" },
            { status: 429 },
          ),
        ).fetch,
      ).upsertContact({ externalId: "a" }),
    ).rejects.toMatchObject({ name: "RetryableError" });
  });

  it("creates our unique id property only when missing", async () => {
    const f = fake((c) =>
      c.method === "GET" ? Response.json({}, { status: 404 }) : Response.json({ name: "lead_automation_id" }),
    );
    await hubspotEnsureIdProperty({ token: "t", fetch: f.fetch });
    expect(f.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /crm/properties/2026-09/contacts/lead_automation_id",
      "POST /crm/properties/2026-09/contacts",
    ]);
    expect(f.calls[1]!.body).toMatchObject({
      name: "lead_automation_id",
      type: "string",
      fieldType: "text",
      hasUniqueValue: true,
    });
  });
});

describe("mapStages", () => {
  it("maps HubSpot's default pipeline by label", () => {
    const stages = [
      {
        id: "appointmentscheduled",
        label: "Appointment scheduled",
        displayOrder: 0,
        metadata: { isClosed: "false" },
      },
      { id: "qualifiedtobuy", label: "Qualified to buy", displayOrder: 1, metadata: { isClosed: "false" } },
      {
        id: "closedwon",
        label: "Closed won",
        displayOrder: 5,
        metadata: { isClosed: "true", probability: "1.0" },
      },
      {
        id: "closedlost",
        label: "Closed lost",
        displayOrder: 6,
        metadata: { isClosed: "true", probability: "0" },
      },
    ];
    expect(mapStages(stages)).toEqual(stageIds);
  });

  it("falls back to positions for custom pipelines", () => {
    const stages = [
      { id: "s1", label: "New", displayOrder: 0 },
      { id: "s2", label: "Visit", displayOrder: 1 },
      { id: "won", label: "Won", displayOrder: 2, metadata: { isClosed: "true", probability: "1.0" } },
      { id: "nope", label: "Dead", displayOrder: 3, metadata: { isClosed: "true", probability: "0" } },
    ];
    expect(mapStages(stages)).toEqual({ qualified: "s1", booked: "s2", lost: "nope" });
  });
});
