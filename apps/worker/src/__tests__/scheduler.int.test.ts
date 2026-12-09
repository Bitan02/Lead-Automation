import { createDatabase, eq, scheduleReminders, schema as s, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { createLogger } from "@repo/shared/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processScheduled, sweepScheduled, type SchedulerDeps } from "../processors/scheduler";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let ruleId: string;
const logger = createLogger({ name: "t", level: "silent" });
let n = 0;

const calls: Array<{ kind: string; args: unknown[] }> = [];
const producer: SchedulerDeps["producer"] = {
  scheduled: async (...args) => void calls.push({ kind: "scheduled", args }),
  agent: async (...args) => void calls.push({ kind: "agent", args }),
};
const depsAt = (iso: string): SchedulerDeps => ({ db, producer, logger, now: () => new Date(iso) });

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "sched",
    name: "Acme Realty",
    ownerEmail: "o@sched.test",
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

/** Confirmed appointment (Chicago lead) with reminders scheduled as the booking tool does. */
async function booked(startsAt: string, opts: { optedOut?: boolean; bookedAt?: string } = {}) {
  const i = ++n;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({
        organizationId: orgId,
        phone: `+1512555${String(4000 + i).padStart(4, "0")}`,
        timezone: "America/Chicago",
        optedOutAt: opts.optedOut ? new Date() : null,
      })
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
        calendarKey: `cal-${i}`,
        startsAt: start,
        endsAt: new Date(start.getTime() + 30 * 60_000),
        leadTimezone: "America/Chicago",
        status: "confirmed",
        idempotencyKey: `k-${i}`,
      })
      .returning(),
  );
  const created = await db.withTenant(orgId, (tx) =>
    scheduleReminders(
      tx,
      { organizationId: orgId, appointmentId: appt!.id, conversationId: conv!.id, startsAt: start },
      new Date(opts.bookedAt ?? "2026-12-01T12:00:00Z"),
    ),
  );
  const jobs = await m((tx) =>
    tx.select().from(s.scheduledJobs).where(eq(s.scheduledJobs.appointmentId, appt!.id)),
  );
  return { appt: appt!, conv: conv!, created, jobs: Object.fromEntries(jobs.map((j) => [j.kind, j])) };
}

const job = async (id: string) =>
  (await m((tx) => tx.select().from(s.scheduledJobs).where(eq(s.scheduledJobs.id, id))))[0]!;
const outbound = (convId: string) =>
  m((tx) => tx.select().from(s.messages).where(eq(s.messages.conversationId, convId))).then((r) =>
    r.filter((x) => x.direction === "out"),
  );

describe("reminders", () => {
  it("schedules 24 h and 1 h reminders, idempotently, and skips ones already too late", async () => {
    // Thu 2026-12-17 15:00 UTC = 9:00 AM Chicago.
    const { appt, created, jobs } = await booked("2026-12-17T15:00:00Z");
    expect(created).toBe(2);
    expect(jobs.reminder_24h!.runAt).toEqual(new Date("2026-12-16T15:00:00Z"));
    expect(jobs.reminder_1h!.runAt).toEqual(new Date("2026-12-17T14:00:00Z"));
    const again = await db.withTenant(orgId, (tx) =>
      scheduleReminders(
        tx,
        { organizationId: orgId, appointmentId: appt.id, conversationId: null, startsAt: appt.startsAt },
        new Date("2026-12-01T12:00:00Z"),
      ),
    );
    expect(again).toBe(0);

    // Booked 3 hours ahead: only the 1 h reminder makes sense.
    const late = await booked("2026-12-17T18:00:00Z", { bookedAt: "2026-12-17T15:00:00Z" });
    expect(Object.keys(late.jobs)).toEqual(["reminder_1h"]);
  });

  it("the sweeper enqueues only due rows, once, and recovers rows stuck as enqueued", async () => {
    const { jobs } = await booked("2026-12-18T16:00:00Z");
    calls.length = 0;
    await sweepScheduled(depsAt("2026-12-17T15:59:00Z")); // 1 minute before the 24 h reminder
    expect(calls.filter((c) => c.args[1] === jobs.reminder_24h!.id)).toHaveLength(0);
    await sweepScheduled(depsAt("2026-12-17T16:00:30Z"));
    expect(calls.filter((c) => c.args[1] === jobs.reminder_24h!.id)).toHaveLength(1);
    expect((await job(jobs.reminder_24h!.id)).status).toBe("enqueued");
    await sweepScheduled(depsAt("2026-12-17T16:01:00Z"));
    expect(calls.filter((c) => c.args[1] === jobs.reminder_24h!.id)).toHaveLength(1);
    // Lost queue job: enqueued 10+ minutes ago (by the DB clock) and never finished.
    await m((tx) =>
      tx
        .update(s.scheduledJobs)
        .set({ updatedAt: new Date(Date.now() - 11 * 60_000) })
        .where(eq(s.scheduledJobs.id, jobs.reminder_24h!.id)),
    );
    await sweepScheduled(depsAt("2026-12-17T16:30:00Z"));
    expect(calls.filter((c) => c.args[1] === jobs.reminder_24h!.id)).toHaveLength(2);
  });

  it("sends the reminder in the lead's time zone through the outbox, exactly once", async () => {
    const { conv, jobs } = await booked("2026-12-17T15:00:00Z");
    const deps = depsAt("2026-12-16T15:00:20Z"); // 9:00 AM Chicago the day before
    expect(await processScheduled(deps, orgId, jobs.reminder_24h!.id)).toEqual({ status: "done" });
    expect(await processScheduled(deps, orgId, jobs.reminder_24h!.id)).toMatchObject({
      status: "cancelled",
      reason: "already done",
    });
    const out = await outbound(conv.id);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ author: "system", status: "queued" });
    expect(out[0]!.body).toBe(
      "Reminder: your Buyer consultation (phone) with Acme Realty is on Thu Dec 17, 9:00 AM CST. Reply here if you need to reschedule.",
    );
    const [ob] = await m((tx) =>
      tx
        .select()
        .from(s.outbox)
        .where(eq(s.outbox.idempotencyKey, `sched:${jobs.reminder_24h!.id}`)),
    );
    expect(ob).toBeTruthy();
  });

  it("waits out quiet hours when there is time, otherwise skips", async () => {
    // Meeting Fri 9:00 AM Chicago; the 1 h reminder would fire at 8:00 AM, outside quiet hours.
    // Force the question: process the 24 h reminder at 22:00 Chicago (quiet) the night before.
    const { conv, jobs } = await booked("2026-12-18T15:00:00Z");
    const r = await processScheduled(depsAt("2026-12-17T04:00:00Z"), orgId, jobs.reminder_24h!.id); // 22:00 Wed Chicago
    expect(r.status).toBe("rescheduled");
    expect(await job(jobs.reminder_24h!.id)).toMatchObject({
      status: "scheduled",
      runAt: new Date("2026-12-17T14:00:00Z"),
    });
    expect(await outbound(conv.id)).toHaveLength(0);

    // A meeting at 8:05 AM: quiet hours end at 8:00, which leaves under 10 minutes.
    const early = await booked("2026-12-18T14:05:00Z");
    const r2 = await processScheduled(depsAt("2026-12-18T13:05:00Z"), orgId, early.jobs.reminder_1h!.id); // 7:05 AM
    expect(r2).toMatchObject({ status: "cancelled", reason: "quiet hours until the appointment" });
  });

  it("does not remind opted-out leads or cancelled appointments", async () => {
    const out = await booked("2026-12-19T16:00:00Z", { optedOut: true });
    expect(
      await processScheduled(depsAt("2026-12-18T16:00:00Z"), orgId, out.jobs.reminder_24h!.id),
    ).toMatchObject({ status: "cancelled", reason: "lead opted out" });

    const c = await booked("2026-12-19T17:00:00Z");
    await m((tx) =>
      tx.update(s.appointments).set({ status: "cancelled" }).where(eq(s.appointments.id, c.appt.id)),
    );
    expect(
      await processScheduled(depsAt("2026-12-18T17:00:00Z"), orgId, c.jobs.reminder_24h!.id),
    ).toMatchObject({ status: "cancelled", reason: "appointment not confirmed" });
    expect(await outbound(c.conv.id)).toHaveLength(0);
  });
});

describe("quiet-hours release", () => {
  it("starts the agent run that was held", async () => {
    const [lead] = await m((tx) =>
      tx.insert(s.leads).values({ organizationId: orgId, phone: "+15125559001" }).returning(),
    );
    const [conv] = await m((tx) =>
      tx
        .insert(s.conversations)
        .values({ organizationId: orgId, leadId: lead!.id, channel: "sms" })
        .returning(),
    );
    const [row] = await m((tx) =>
      tx
        .insert(s.scheduledJobs)
        .values({
          organizationId: orgId,
          conversationId: conv!.id,
          kind: "quiet_hours_release",
          payload: { trigger: "inbound" },
          runAt: new Date("2026-12-15T14:00:00Z"),
          dedupeKey: `quiet:${conv!.id}`,
        })
        .returning(),
    );
    calls.length = 0;
    expect(await processScheduled(depsAt("2026-12-15T14:00:10Z"), orgId, row!.id)).toEqual({
      status: "done",
    });
    expect(calls).toEqual([{ kind: "agent", args: [orgId, conv!.id, "inbound", 0] }]);
  });
});

describe("follow-up jobs", () => {
  async function due(
    opts: {
      channel?: "sms" | "whatsapp";
      state?: "QUALIFYING" | "BOOKED";
      control?: "ai" | "human";
      repliedAfter?: boolean;
      lastInboundHoursAgo?: number;
    } = {},
  ) {
    const i = ++n;
    const [lead] = await m((tx) =>
      tx
        .insert(s.leads)
        .values({ organizationId: orgId, phone: `+1512555${String(6500 + i)}` })
        .returning(),
    );
    const lastInboundAt = new Date(Date.now() - (opts.lastInboundHoursAgo ?? 2) * 3_600_000);
    const [conv] = await m((tx) =>
      tx
        .insert(s.conversations)
        .values({
          organizationId: orgId,
          leadId: lead!.id,
          channel: opts.channel ?? "sms",
          state: opts.state ?? "QUALIFYING",
          control: opts.control ?? "ai",
          lastInboundAt,
        })
        .returning(),
    );
    const [job] = await m((tx) =>
      tx
        .insert(s.scheduledJobs)
        .values({
          organizationId: orgId,
          conversationId: conv!.id,
          kind: "follow_up",
          runAt: new Date(Date.now() - 1000),
          dedupeKey: `fu-${i}`,
          payload: { stepNo: 1, hint: "check in", sequenceId: "x" },
        })
        .returning(),
    );
    if (opts.repliedAfter)
      await m((tx) =>
        tx
          .update(s.conversations)
          .set({ lastInboundAt: new Date(job!.createdAt.getTime() + 60_000) })
          .where(eq(s.conversations.id, conv!.id)),
      );
    return { convId: conv!.id, jobId: job!.id };
  }
  const process = (jobId: string) => processScheduled(depsAt(new Date().toISOString()), orgId, jobId);

  it("hands a due follow-up to the agent", async () => {
    calls.length = 0;
    const d = await due();
    expect(await process(d.jobId)).toEqual({ status: "done" });
    expect(calls).toEqual([{ kind: "agent", args: [orgId, d.convId, "follow_up", 0] }]);
  });

  it.each([
    ["the lead replied", { repliedAfter: true }, "lead replied"],
    ["staff took over", { control: "human" as const }, "staff has control"],
    ["the lead booked", { state: "BOOKED" as const }, "stage BOOKED"],
    [
      "WhatsApp window closed",
      { channel: "whatsapp" as const, lastInboundHoursAgo: 30 },
      "WhatsApp 24-hour window closed (templates not supported yet)",
    ],
  ])("cancels when %s", async (_name, opts, reason) => {
    calls.length = 0;
    const d = await due(opts);
    expect(await process(d.jobId)).toEqual({ status: "cancelled", reason });
    expect(calls).toEqual([]);
  });

  it("WhatsApp inside the 24-hour window is fine", async () => {
    const d = await due({ channel: "whatsapp", lastInboundHoursAgo: 3 });
    expect((await process(d.jobId)).status).toBe("done");
  });
});
