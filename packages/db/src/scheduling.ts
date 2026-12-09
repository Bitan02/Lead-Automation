import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { TenantTx } from "./client";
import { queueCrmSync } from "./outbound";
import * as s from "./schema";

/** Reminders closer than this to the moment they are scheduled are skipped (they'd arrive too late to help). */
const MIN_LEAD_MS = 10 * 60_000;

export const REMINDERS = [
  { kind: "reminder_24h" as const, beforeMs: 24 * 3_600_000 },
  { kind: "reminder_1h" as const, beforeMs: 3_600_000 },
];

/**
 * Schedules the 24 h and 1 h reminders for a confirmed appointment (ADR-0008: scheduled work lives
 * in Postgres). Idempotent: dedupe keys are per appointment and kind.
 */
export async function scheduleReminders(
  tx: TenantTx,
  a: { organizationId: string; appointmentId: string; conversationId: string | null; startsAt: Date },
  now: Date,
): Promise<number> {
  const rows = REMINDERS.map((r) => ({ ...r, runAt: new Date(a.startsAt.getTime() - r.beforeMs) }))
    .filter((r) => r.runAt.getTime() - now.getTime() >= MIN_LEAD_MS)
    .map((r) => ({
      organizationId: a.organizationId,
      appointmentId: a.appointmentId,
      conversationId: a.conversationId,
      kind: r.kind,
      runAt: r.runAt,
      dedupeKey: `${r.kind}:${a.appointmentId}`,
    }));
  await queueCrmSync(tx, {
    organizationId: a.organizationId,
    appointmentId: a.appointmentId,
    key: `appt:${a.appointmentId}:confirmed`,
  });
  if (rows.length === 0) return 0;
  const inserted = await tx
    .insert(s.scheduledJobs)
    .values(rows)
    .onConflictDoNothing()
    .returning({ id: s.scheduledJobs.id });
  return inserted.length;
}

/** Cancels pending scheduled work for an appointment (rescheduled or cancelled). */
export async function cancelScheduledFor(tx: TenantTx, appointmentId: string): Promise<number> {
  // Also the moment the CRM meeting changes (cancelled or rescheduled).
  const [appt] = await tx
    .select({ organizationId: s.appointments.organizationId, status: s.appointments.status })
    .from(s.appointments)
    .where(eq(s.appointments.id, appointmentId));
  if (appt)
    await queueCrmSync(tx, {
      organizationId: appt.organizationId,
      appointmentId,
      key: `appt:${appointmentId}:${appt.status}`,
    });
  const rows = await tx
    .update(s.scheduledJobs)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(s.scheduledJobs.appointmentId, appointmentId),
        inArray(s.scheduledJobs.status, ["scheduled", "enqueued"]),
      ),
    )
    .returning({ id: s.scheduledJobs.id });
  return rows.length;
}

/** Stages where a lead who stops replying gets nudged. */
export const FOLLOW_UP_STATES = ["ENGAGED", "QUALIFYING", "QUALIFIED", "BOOKING", "NURTURE"] as const;

export interface FollowUpPayload {
  [key: string]: unknown;
  sequenceId: string;
  stepNo: number;
  hint: string;
}

/** Cancels the conversation's pending follow-ups (the lead replied, or a new sequence starts). */
export async function cancelFollowUps(tx: TenantTx, conversationId: string): Promise<number> {
  const rows = await tx
    .update(s.scheduledJobs)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(s.scheduledJobs.conversationId, conversationId),
        eq(s.scheduledJobs.kind, "follow_up"),
        inArray(s.scheduledJobs.status, ["scheduled", "enqueued"]),
      ),
    )
    .returning({ id: s.scheduledJobs.id });
  return rows.length;
}

/**
 * After an AI message, schedules the next step of the tenant's active follow-up sequence (step 1
 * after a normal reply, step n+1 after follow-up n). Each step's delay counts from the message
 * just sent. Replaces any pending follow-up, so there is at most one per conversation.
 * Returns the scheduled step, or null when the sequence is finished or none is active.
 */
export async function scheduleNextFollowUp(
  tx: TenantTx,
  a: { organizationId: string; conversationId: string; afterStep: number; key: string },
  now: Date,
): Promise<FollowUpPayload | null> {
  await cancelFollowUps(tx, a.conversationId);
  const [seq] = await tx
    .select({ id: s.followUpSequences.id })
    .from(s.followUpSequences)
    .where(eq(s.followUpSequences.active, true))
    .orderBy(asc(s.followUpSequences.createdAt))
    .limit(1);
  if (!seq) return null;
  const [step] = await tx
    .select()
    .from(s.followUpSteps)
    .where(and(eq(s.followUpSteps.sequenceId, seq.id), eq(s.followUpSteps.stepNo, a.afterStep + 1)));
  if (!step) return null;
  const payload: FollowUpPayload = { sequenceId: seq.id, stepNo: step.stepNo, hint: step.templateHint };
  await tx
    .insert(s.scheduledJobs)
    .values({
      organizationId: a.organizationId,
      conversationId: a.conversationId,
      kind: "follow_up",
      payload,
      runAt: new Date(now.getTime() + step.delayMinutes * 60_000),
      dedupeKey: `follow_up:${a.key}`,
    })
    .onConflictDoNothing();
  return payload;
}

/** The follow-up step that most recently came due for a conversation (for the follow-up turn). */
export async function dueFollowUp(
  tx: TenantTx,
  conversationId: string,
): Promise<(FollowUpPayload & { jobId: string; dueAt: Date }) | null> {
  const [job] = await tx
    .select()
    .from(s.scheduledJobs)
    .where(
      and(
        eq(s.scheduledJobs.conversationId, conversationId),
        eq(s.scheduledJobs.kind, "follow_up"),
        eq(s.scheduledJobs.status, "done"),
      ),
    )
    .orderBy(desc(s.scheduledJobs.runAt))
    .limit(1);
  if (!job) return null;
  const p = job.payload as FollowUpPayload & { usedByRun?: string };
  if (p.usedByRun) return null; // this nudge already went out (or was answered by a handoff)
  return {
    jobId: job.id,
    sequenceId: p.sequenceId,
    stepNo: Number(p.stepNo),
    hint: String(p.hint ?? ""),
    dueAt: job.runAt,
  };
}

/** Marks a due follow-up as handled by an agent turn, so a repeated job doesn't nudge twice. */
export async function markFollowUpUsed(tx: TenantTx, jobId: string, runId: string): Promise<void> {
  await tx
    .update(s.scheduledJobs)
    .set({ payload: sql`${s.scheduledJobs.payload} || ${JSON.stringify({ usedByRun: runId })}::jsonb` })
    .where(eq(s.scheduledJobs.id, jobId));
}
