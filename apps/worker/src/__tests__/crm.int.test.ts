import {
  and,
  cancelScheduledFor,
  createDatabase,
  eq,
  openHandoff,
  queueCrmSync,
  scheduleReminders,
  schema as s,
  type Database,
} from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { HubspotAuthError, MockCrm, type CrmAdapter } from "@repo/integrations";
import { createLogger } from "@repo/shared/logger";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processCrmSync, type CrmDeps } from "../processors/crm";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let integrationId: string;
let ruleId: string;
let n = 0;
let crm: MockCrm;
let override: CrmAdapter | undefined;
const logger = createLogger({ name: "t", level: "silent" });
const deps = (): CrmDeps => ({ db, logger, crmFor: () => override ?? crm });
const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "crm",
    name: "Acme Realty",
    ownerEmail: "o@crm.test",
    smsNumber: "+15125550100",
  }));
  // The seed connects the mock CRM.
  const [row] = await m((tx) =>
    tx
      .select()
      .from(s.integrations)
      .where(and(eq(s.integrations.organizationId, orgId), eq(s.integrations.kind, "crm"))),
  );
  integrationId = row!.id;
  const [rule] = await m((tx) =>
    tx.select({ id: s.bookingRules.id }).from(s.bookingRules).where(eq(s.bookingRules.organizationId, orgId)),
  );
  ruleId = rule!.id;
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

beforeEach(async () => {
  crm = new MockCrm();
  override = undefined;
  await m((tx) =>
    tx.update(s.integrations).set({ status: "connected" }).where(eq(s.integrations.id, integrationId)),
  );
});

async function lead(stage: (typeof s.leads.$inferInsert)["stage"] = "NEW") {
  const i = ++n;
  const [l] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({
        organizationId: orgId,
        name: `Dana Lee ${i}`,
        phone: `+1512555${7000 + i}`,
        email: `dana${i}@x.test`,
        stage,
      })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: l!.id, channel: "sms", state: "ENGAGED" })
      .returning(),
  );
  return { leadId: l!.id, convId: conv!.id };
}

/** Runs every pending CRM row, oldest first. */
async function drain() {
  const rows = await m((tx) =>
    tx
      .select()
      .from(s.outbox)
      .where(and(eq(s.outbox.kind, "crm_upsert"), eq(s.outbox.status, "pending")))
      .orderBy(s.outbox.createdAt),
  );
  const out = [];
  for (const r of rows) out.push(await processCrmSync(deps(), orgId, r.id, { isLast: false }));
  return out;
}

const leadRow = async (id: string) =>
  (await m((tx) => tx.select().from(s.leads).where(eq(s.leads.id, id))))[0]!;

describe("CRM sync", () => {
  it("creates the contact, then the deal as the lead qualifies and books, then logs the meeting", async () => {
    const { leadId, convId } = await lead();
    await db.withTenant(orgId, (tx) =>
      queueCrmSync(tx, { organizationId: orgId, leadId, key: `lead:${leadId}:new` }),
    );
    expect(await drain()).toEqual([{ status: "synced" }]);
    const contact = crm.contacts.get(leadId)!;
    expect(contact).toMatchObject({ firstName: "Dana", lastName: `Lee ${n}`, phone: `+1512555${7000 + n}` });
    expect(crm.deals.size).toBe(0);
    expect((await leadRow(leadId)).crmContactId).toBe(contact.id);

    await m((tx) => tx.update(s.leads).set({ stage: "QUALIFIED" }).where(eq(s.leads.id, leadId)));
    await db.withTenant(orgId, (tx) =>
      queueCrmSync(tx, { organizationId: orgId, leadId, key: `lead:${leadId}:QUALIFIED` }),
    );
    await drain();
    const dealId = (await leadRow(leadId)).crmDealId!;
    expect(crm.deals.get(dealId)).toMatchObject({ contactId: contact.id, stage: "qualified" });

    // Booking: stage and meeting.
    await m((tx) => tx.update(s.leads).set({ stage: "BOOKED" }).where(eq(s.leads.id, leadId)));
    const start = new Date(Date.now() + 3 * 86_400_000);
    const [appt] = await m((tx) =>
      tx
        .insert(s.appointments)
        .values({
          organizationId: orgId,
          leadId,
          conversationId: convId,
          bookingRuleId: ruleId,
          calendarKey: "mock:1",
          startsAt: start,
          endsAt: new Date(start.getTime() + 1_800_000),
          leadTimezone: "America/Chicago",
          status: "confirmed",
          idempotencyKey: `crm-${n}`,
        })
        .returning(),
    );
    await db.withTenant(orgId, (tx) =>
      scheduleReminders(
        tx,
        { organizationId: orgId, appointmentId: appt!.id, conversationId: convId, startsAt: start },
        new Date(),
      ),
    );
    await drain();
    expect(crm.deals.get(dealId)!.stage).toBe("booked");
    expect(crm.deals.size).toBe(1);
    const [meeting] = [...crm.meetings.values()];
    expect(meeting).toMatchObject({ contactId: contact.id, outcome: "SCHEDULED", start });

    // Cancelling updates the same meeting.
    await m((tx) =>
      tx.update(s.appointments).set({ status: "cancelled" }).where(eq(s.appointments.id, appt!.id)),
    );
    await db.withTenant(orgId, (tx) => cancelScheduledFor(tx, appt!.id));
    await drain();
    expect(crm.meetings.size).toBe(1);
    expect(crm.meetings.get(meeting!.id)!.outcome).toBe("CANCELED");
  });

  it("a handoff adds a note with the reason and the latest messages", async () => {
    const { convId } = await lead();
    await m((tx) =>
      tx.insert(s.messages).values({
        organizationId: orgId,
        conversationId: convId,
        direction: "in",
        channel: "sms",
        author: "lead",
        body: "can I talk to a person?",
        providerId: `p-${n}`,
        status: "received",
      }),
    );
    await db.withTenant(orgId, (tx) =>
      openHandoff(tx, { organizationId: orgId, conversationId: convId, reason: "requested_human" }),
    );
    await drain();
    expect(crm.notes).toHaveLength(1);
    expect(crm.notes[0]!.body).toContain("requested human");
    expect(crm.notes[0]!.body).toContain("Lead: can I talk to a person?");
  });

  it("a rejected key marks the CRM connection as needing attention and stops", async () => {
    const { leadId } = await lead();
    override = {
      ...crm,
      name: "x",
      upsertContact: () => Promise.reject(new HubspotAuthError("revoked")),
    } as unknown as CrmAdapter;
    await db.withTenant(orgId, (tx) =>
      queueCrmSync(tx, { organizationId: orgId, leadId, key: `lead:${leadId}:auth` }),
    );
    expect(await drain()).toEqual([{ status: "auth_error" }]);
    const [row] = await m((tx) =>
      tx.select().from(s.integrations).where(eq(s.integrations.id, integrationId)),
    );
    expect(row!.status).toBe("error");
    // While it's in error, nothing new is queued.
    expect(
      await db.withTenant(orgId, (tx) =>
        queueCrmSync(tx, { organizationId: orgId, leadId, key: `lead:${leadId}:later` }),
      ),
    ).toBe(false);
  });

  it("temporary failures are retried; the last attempt marks the row dead", async () => {
    const { leadId } = await lead();
    override = { upsertContact: () => Promise.reject(new Error("socket hang up")) } as unknown as CrmAdapter;
    await db.withTenant(orgId, (tx) =>
      queueCrmSync(tx, { organizationId: orgId, leadId, key: `lead:${leadId}:flaky` }),
    );
    const [row] = await m((tx) =>
      tx
        .select()
        .from(s.outbox)
        .where(eq(s.outbox.idempotencyKey, `crm:lead:${leadId}:flaky`)),
    );
    await expect(processCrmSync(deps(), orgId, row!.id, { isLast: false })).rejects.toThrow("socket hang up");
    await expect(processCrmSync(deps(), orgId, row!.id, { isLast: true })).rejects.toThrow("socket hang up");
    const [after] = await m((tx) => tx.select().from(s.outbox).where(eq(s.outbox.id, row!.id)));
    expect(after!.status).toBe("dead");
  });
});
