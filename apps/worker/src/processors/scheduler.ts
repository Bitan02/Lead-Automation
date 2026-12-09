import { formatSlotLabel, quietHoursRelease } from "@repo/agent";
import {
  and,
  eq,
  FOLLOW_UP_STATES,
  inArray,
  lt,
  lte,
  or,
  queueOutboundMessage,
  schema as s,
  sql,
  type Database,
} from "@repo/db";
import type { Producer } from "@repo/queue";
import type { Logger } from "@repo/shared/logger";

export interface SchedulerDeps {
  db: Database;
  producer: Pick<Producer, "scheduled" | "agent">;
  logger: Logger;
  now?: () => Date;
}

const BATCH = 100;
/** ADR-0008: up to this much jitter on scheduled work. */
const SWEEP_MS = 15_000;
/** Rows enqueued this long ago without finishing are re-enqueued (the queue job may be lost). */
const STALE_ENQUEUED_MS = 10 * 60_000;
/** Don't send a reminder this close to (or after) the appointment. */
const REMINDER_CUTOFF_MS = 10 * 60_000;

/**
 * Claims due scheduled_jobs and enqueues them (jobId = row id, so re-enqueueing is a no-op).
 * Enqueue happens before the claim commits; a crash in between leaves the row due and the next
 * sweep enqueues the same job id again.
 */
export async function sweepScheduled(deps: SchedulerDeps): Promise<number> {
  const now = deps.now?.() ?? new Date();
  return deps.db.withSystem(async (tx) => {
    const due = await tx
      .select({
        id: s.scheduledJobs.id,
        organizationId: s.scheduledJobs.organizationId,
        runAt: s.scheduledJobs.runAt,
      })
      .from(s.scheduledJobs)
      .where(
        or(
          and(eq(s.scheduledJobs.status, "scheduled"), lte(s.scheduledJobs.runAt, now)),
          and(
            eq(s.scheduledJobs.status, "enqueued"),
            // updated_at is written by the database clock, so compare against it too.
            lt(s.scheduledJobs.updatedAt, sql`now() - make_interval(secs => ${STALE_ENQUEUED_MS / 1000})`),
          ),
        ),
      )
      .orderBy(s.scheduledJobs.runAt)
      .limit(BATCH)
      .for("update", { skipLocked: true });
    for (const r of due) await deps.producer.scheduled(r.organizationId, r.id, r.runAt);
    if (due.length) {
      await tx
        .update(s.scheduledJobs)
        .set({ status: "enqueued", updatedAt: sql`now()` })
        .where(
          inArray(
            s.scheduledJobs.id,
            due.map((r) => r.id),
          ),
        );
    }
    return due.length;
  });
}

export function startScheduler(deps: SchedulerDeps, opts: { intervalMs?: number } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      while ((await sweepScheduled(deps)) === BATCH) {
        /* drain */
      }
    } catch (err) {
      deps.logger.error({ err }, "scheduler sweep failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? SWEEP_MS);
  void tick();
  return async () => {
    clearInterval(timer);
    while (running) await new Promise((r) => setTimeout(r, 20));
  };
}

export type ScheduledOutcome = { status: "done" | "cancelled" | "failed" | "rescheduled"; reason?: string };

/** Runs one scheduled job. Safe to run twice: the row is locked and its status checked first. */
export async function processScheduled(
  deps: SchedulerDeps,
  orgId: string,
  scheduledJobId: string,
): Promise<ScheduledOutcome> {
  const now = deps.now?.() ?? new Date();
  return deps.db.withTenant(orgId, async (tx) => {
    const [job] = await tx
      .select()
      .from(s.scheduledJobs)
      .where(eq(s.scheduledJobs.id, scheduledJobId))
      .for("update");
    if (!job) return { status: "cancelled", reason: "not found" };
    if (job.status !== "scheduled" && job.status !== "enqueued")
      return { status: "cancelled", reason: `already ${job.status}` };

    const finish = async (out: ScheduledOutcome, runAt?: Date) => {
      await tx
        .update(s.scheduledJobs)
        .set(
          out.status === "rescheduled"
            ? { status: "scheduled", runAt }
            : { status: out.status, payload: { ...job.payload, result: out.reason ?? out.status } },
        )
        .where(eq(s.scheduledJobs.id, job.id));
      return out;
    };

    switch (job.kind) {
      case "quiet_hours_release": {
        if (!job.conversationId) return finish({ status: "failed", reason: "no conversation" });
        const trigger =
          job.payload.trigger === "new_lead" || job.payload.trigger === "follow_up"
            ? job.payload.trigger
            : "inbound";
        // No debounce: the agent run re-checks everything (control, opt-out, quiet hours).
        await deps.producer.agent(orgId, job.conversationId, trigger, 0);
        return finish({ status: "done" });
      }
      case "reminder_24h":
      case "reminder_1h": {
        if (!job.appointmentId) return finish({ status: "failed", reason: "no appointment" });
        const [appt] = await tx.select().from(s.appointments).where(eq(s.appointments.id, job.appointmentId));
        if (!appt || appt.status !== "confirmed")
          return finish({ status: "cancelled", reason: "appointment not confirmed" });
        if (appt.startsAt.getTime() - now.getTime() < REMINDER_CUTOFF_MS)
          return finish({ status: "cancelled", reason: "too late" });
        const [lead] = await tx.select().from(s.leads).where(eq(s.leads.id, appt.leadId));
        if (!lead || lead.optedOutAt) return finish({ status: "cancelled", reason: "lead opted out" });
        const convId = appt.conversationId;
        const [conv] = convId
          ? await tx.select().from(s.conversations).where(eq(s.conversations.id, convId))
          : [];
        if (!conv) return finish({ status: "cancelled", reason: "no conversation to remind on" });
        const [settings] = await tx.select().from(s.agentSettings).limit(1);
        const [org] = await tx.select().from(s.organizations).where(eq(s.organizations.id, orgId));
        const [rule] = await tx
          .select()
          .from(s.bookingRules)
          .where(eq(s.bookingRules.id, appt.bookingRuleId));
        const tz = lead.timezone ?? appt.leadTimezone ?? org!.timezone;

        // Reminders are proactive: they wait out quiet hours if that still leaves time before the meeting.
        if (settings) {
          const release = quietHoursRelease(now, tz, { ...settings.quietHours, replyGraceMinutes: 0 }, null);
          if (release) {
            if (appt.startsAt.getTime() - release.getTime() >= REMINDER_CUTOFF_MS)
              return finish({ status: "rescheduled" }, release);
            return finish({ status: "cancelled", reason: "quiet hours until the appointment" });
          }
        }

        const when = formatSlotLabel(appt.startsAt, tz);
        const what = rule?.meetingType ?? "appointment";
        const business = settings?.businessName ?? org!.name;
        const body =
          job.kind === "reminder_24h"
            ? `Reminder: your ${what} with ${business} is on ${when}. Reply here if you need to reschedule.`
            : `See you soon! Your ${what} with ${business} starts at ${when}.`;
        await queueOutboundMessage(tx, {
          organizationId: orgId,
          conversationId: conv.id,
          channel: conv.channel,
          body,
          author: "system",
          idempotencyKey: `sched:${job.id}`,
        });
        return finish({ status: "done" });
      }
      case "follow_up": {
        if (!job.conversationId) return finish({ status: "failed", reason: "no conversation" });
        const [conv] = await tx
          .select()
          .from(s.conversations)
          .where(eq(s.conversations.id, job.conversationId));
        if (!conv) return finish({ status: "cancelled", reason: "conversation deleted" });
        const [lead] = await tx.select().from(s.leads).where(eq(s.leads.id, conv.leadId));
        if (!lead || lead.optedOutAt) return finish({ status: "cancelled", reason: "lead opted out" });
        if (conv.control === "human") return finish({ status: "cancelled", reason: "staff has control" });
        if (!(FOLLOW_UP_STATES as readonly string[]).includes(conv.state))
          return finish({ status: "cancelled", reason: `stage ${conv.state}` });
        if (conv.lastInboundAt && conv.lastInboundAt > job.createdAt)
          return finish({ status: "cancelled", reason: "lead replied" });
        // WhatsApp only allows free-form messages within 24 h of the lead's last message; outside
        // it needs an approved template, which isn't supported yet (risk R5).
        if (
          conv.channel === "whatsapp" &&
          (!conv.lastInboundAt || now.getTime() - conv.lastInboundAt.getTime() > 24 * 3_600_000)
        )
          return finish({
            status: "cancelled",
            reason: "WhatsApp 24-hour window closed (templates not supported yet)",
          });
        // The agent turn writes the nudge (and applies quiet hours itself), then schedules the next step.
        await deps.producer.agent(orgId, conv.id, "follow_up", 0);
        return finish({ status: "done" });
      }
    }
  });
}
