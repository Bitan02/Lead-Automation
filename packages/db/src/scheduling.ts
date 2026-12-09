import { and, eq, inArray } from "drizzle-orm";
import type { TenantTx } from "./client";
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
