import { bookingEventId, type CalendarResolver } from "@repo/agent";
import { createDatabase, eq, schema as s, sql, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import type { CalendarAdapter } from "@repo/integrations";
import { createLogger } from "@repo/shared/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reconcilePending } from "../processors/reconcile";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let ruleId: string;
let calendarKey: string;
let n = 0;
const logger = createLogger({ name: "t", level: "silent" });
const NOW = new Date("2026-12-10T12:00:00Z");

/** Provider bookings by our event id; cancelled ids recorded. */
const provider = { byOurId: new Map<string, string>(), cancelled: [] as string[] };
const adapter: CalendarAdapter = {
  name: "stub",
  freeBusy: async () => [],
  createEvent: async () => ({ eventId: "x" }),
  cancelEvent: async (_k, id) => void provider.cancelled.push(id),
  findEvent: async (_k, id) => {
    const uid = provider.byOurId.get(id);
    return uid ? { eventId: uid } : null;
  },
};
const calendars: CalendarResolver = () => adapter;

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "rec",
    name: "Acme",
    ownerEmail: "o@rec.test",
    smsNumber: "+15125550100",
  }));
  const [rule] = await m((tx) =>
    tx.select().from(s.bookingRules).where(eq(s.bookingRules.organizationId, orgId)),
  );
  ruleId = rule!.id;
  const [cal] = await m((tx) =>
    tx.select().from(s.integrations).where(eq(s.integrations.organizationId, orgId)),
  );
  calendarKey = String(cal!.config.calendarKey ?? cal!.config.calendarId);
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

/** A pending appointment created `ageMin` minutes ago (DB clock), as a timed-out booking leaves it. */
async function pending(startsAt: string, ageMin: number, rescheduledFromId?: string) {
  const i = ++n;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({ organizationId: orgId, phone: `+1512555${8000 + i}` })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms", state: "BOOKING" })
      .returning(),
  );
  const start = new Date(startsAt);
  const [a] = await m((tx) =>
    tx
      .insert(s.appointments)
      .values({
        organizationId: orgId,
        leadId: lead!.id,
        conversationId: conv!.id,
        bookingRuleId: ruleId,
        calendarKey,
        startsAt: start,
        endsAt: new Date(start.getTime() + 30 * 60_000),
        leadTimezone: "America/Chicago",
        status: "pending",
        idempotencyKey: `conv:${conv!.id}:${startsAt}`,
        rescheduledFromId,
        createdAt: sql`now() - make_interval(mins => ${ageMin})` as unknown as Date,
      })
      .returning(),
  );
  return { appt: a!, convId: conv!.id };
}

const outbound = (convId: string) =>
  m((tx) => tx.select().from(s.messages).where(eq(s.messages.conversationId, convId)));
const get = async (id: string) =>
  (await m((tx) => tx.select().from(s.appointments).where(eq(s.appointments.id, id))))[0]!;
const deps = () => ({ db, calendars, logger, now: () => NOW });

describe("pending booking reconciler", () => {
  it("found at the provider: confirmed, reminders scheduled, lead told, conversation BOOKED", async () => {
    const { appt, convId } = await pending("2026-12-15T16:00:00.000Z", 5);
    provider.byOurId.set(bookingEventId(appt.idempotencyKey), "bk_found");
    const r = await reconcilePending(deps());
    expect(r[appt.id]).toBe("confirmed");
    expect(await get(appt.id)).toMatchObject({ status: "confirmed", providerEventId: "bk_found" });
    expect(
      await m((tx) => tx.select().from(s.scheduledJobs).where(eq(s.scheduledJobs.appointmentId, appt.id))),
    ).toHaveLength(2);
    const msgs = await outbound(convId);
    expect(msgs.map((x) => x.body)).toEqual([
      "You're confirmed for Tue Dec 15, 10:00 AM CST. We'll send a reminder before then.",
    ]);
    const [conv] = await m((tx) => tx.select().from(s.conversations).where(eq(s.conversations.id, convId)));
    expect(conv!.state).toBe("BOOKED");
    // Idempotent: nothing pending any more.
    expect((await reconcilePending(deps()))[appt.id]).toBeUndefined();
  });

  it("not found yet: waits within the grace period, then releases the time and tells the lead", async () => {
    const young = await pending("2026-12-16T16:00:00.000Z", 5);
    const old = await pending("2026-12-17T16:00:00.000Z", 30);
    const r = await reconcilePending({ ...deps(), now: () => new Date() });
    expect(r[young.appt.id]).toBe("waiting");
    expect(r[old.appt.id]).toBe("released");
    expect((await get(young.appt.id)).status).toBe("pending");
    expect(await get(old.appt.id)).toMatchObject({ status: "cancelled", cancelReason: "provider_error" });
    expect((await outbound(old.convId)).map((x) => x.body)[0]).toContain(
      "couldn't lock in Thu Dec 17, 10:00 AM CST",
    );
  });

  it("leaves just-created pending rows alone (a booking turn may still be finishing)", async () => {
    const fresh = await pending("2026-12-18T16:00:00.000Z", 0);
    expect((await reconcilePending(deps()))[fresh.appt.id]).toBeUndefined();
  });

  it("a confirmed reschedule retires the old appointment and its provider event", async () => {
    const { appt: prev } = await pending("2026-12-21T16:00:00.000Z", 60);
    await m((tx) =>
      tx
        .update(s.appointments)
        .set({ status: "confirmed", providerEventId: "bk_prev" })
        .where(eq(s.appointments.id, prev.id)),
    );
    const { appt } = await pending("2026-12-22T16:00:00.000Z", 5, prev.id);
    provider.byOurId.set(bookingEventId(appt.idempotencyKey), "bk_next");
    expect((await reconcilePending(deps()))[appt.id]).toBe("confirmed");
    expect((await get(prev.id)).status).toBe("rescheduled");
    expect(provider.cancelled).toContain("bk_prev");
  });
});
