import { and, createDatabase, eq, scheduleReminders, schema as s, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processCalcomEvent } from "../processors/calcom";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let ruleId: string;
let n = 0;
const NOW = new Date("2026-12-10T12:00:00Z");

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "calw",
    name: "Acme",
    ownerEmail: "o@calw.test",
    smsNumber: "+15125550100",
  }));
  const [rule] = await m((tx) =>
    tx.select({ id: s.bookingRules.id }).from(s.bookingRules).where(eq(s.bookingRules.organizationId, orgId)),
  );
  ruleId = rule!.id;
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

async function appointment(startsAt: string, status: "pending" | "confirmed", uid: string | null) {
  const i = ++n;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({ organizationId: orgId, phone: `+1512555${String(7000 + i)}` })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms", state: "BOOKED" })
      .returning(),
  );
  const start = new Date(startsAt);
  const [appt] = await m((tx) =>
    tx
      .insert(s.appointments)
      .values({
        organizationId: orgId,
        leadId: lead!.id,
        conversationId: conv!.id,
        bookingRuleId: ruleId,
        calendarKey: "calcom:x:11",
        startsAt: start,
        endsAt: new Date(start.getTime() + 30 * 60_000),
        leadTimezone: "America/Chicago",
        status,
        providerEventId: uid,
        idempotencyKey: `k-${i}`,
      })
      .returning(),
  );
  if (status === "confirmed")
    await db.withTenant(orgId, (tx) =>
      scheduleReminders(
        tx,
        { organizationId: orgId, appointmentId: appt!.id, conversationId: conv!.id, startsAt: start },
        NOW,
      ),
    );
  return appt!;
}

const event = (triggerEvent: string, payload: Record<string, unknown>) =>
  ({
    id: "e",
    organizationId: orgId,
    provider: "calcom:x",
    payload: { triggerEvent, payload },
  }) as unknown as typeof s.webhookEvents.$inferSelect;
const jobs = (appointmentId: string) =>
  m((tx) => tx.select().from(s.scheduledJobs).where(eq(s.scheduledJobs.appointmentId, appointmentId)));
const appt = async (id: string) =>
  (await m((tx) => tx.select().from(s.appointments).where(eq(s.appointments.id, id))))[0]!;

describe("Cal.com booking changes", () => {
  it("cancelled in Cal.com: appointment cancelled, reminders cancelled", async () => {
    const a = await appointment("2026-12-15T16:00:00Z", "confirmed", "bk_c");
    expect((await jobs(a.id)).filter((j) => j.status === "scheduled")).toHaveLength(2);
    expect(await processCalcomEvent(db, event("BOOKING_CANCELLED", { uid: "bk_c" }), NOW)).toMatchObject({
      status: "processed",
    });
    expect(await appt(a.id)).toMatchObject({ status: "cancelled", cancelReason: "cancelled_in_calcom" });
    expect((await jobs(a.id)).every((j) => j.status === "cancelled")).toBe(true);
    // Replay is harmless.
    expect((await processCalcomEvent(db, event("BOOKING_CANCELLED", { uid: "bk_c" }), NOW)).status).toBe(
      "ignored",
    );
  });

  it("rescheduled in Cal.com: new confirmed appointment with the new uid and fresh reminders", async () => {
    const a = await appointment("2026-12-16T16:00:00Z", "confirmed", "bk_old");
    const r = await processCalcomEvent(
      db,
      event("BOOKING_RESCHEDULED", {
        uid: "bk_new",
        rescheduleUid: "bk_old",
        startTime: "2026-12-17T18:00:00Z",
        endTime: "2026-12-17T18:30:00Z",
      }),
      NOW,
    );
    expect(r.status).toBe("processed");
    expect((await appt(a.id)).status).toBe("rescheduled");
    const [moved] = await m((tx) =>
      tx.select().from(s.appointments).where(eq(s.appointments.providerEventId, "bk_new")),
    );
    expect(moved).toMatchObject({
      status: "confirmed",
      rescheduledFromId: a.id,
      leadId: a.leadId,
      startsAt: new Date("2026-12-17T18:00:00Z"),
    });
    expect((await jobs(a.id)).every((j) => j.status === "cancelled")).toBe(true);
    const fresh = await jobs(moved!.id);
    expect(fresh.map((j) => j.runAt.toISOString()).sort()).toEqual([
      "2026-12-16T18:00:00.000Z",
      "2026-12-17T17:00:00.000Z",
    ]);
  });

  it("created by us after an unknown outcome: the pending appointment is confirmed", async () => {
    const a = await appointment("2026-12-18T16:00:00Z", "pending", null);
    const r = await processCalcomEvent(
      db,
      event("BOOKING_CREATED", {
        uid: "bk_p",
        startTime: "2026-12-18T16:00:00Z",
        metadata: { ourEventId: "abc" },
      }),
      NOW,
    );
    expect(r.status).toBe("processed");
    expect(await appt(a.id)).toMatchObject({ status: "confirmed", providerEventId: "bk_p" });
    expect(
      await m((tx) =>
        tx
          .select()
          .from(s.scheduledJobs)
          .where(and(eq(s.scheduledJobs.appointmentId, a.id))),
      ),
    ).toHaveLength(2);
  });

  it("bookings made directly in Cal.com are ignored (Cal.com already blocks those times)", async () => {
    expect(
      (
        await processCalcomEvent(
          db,
          event("BOOKING_CREATED", { uid: "bk_ext", startTime: "2026-12-19T16:00:00Z" }),
          NOW,
        )
      ).status,
    ).toBe("ignored");
  });
});
