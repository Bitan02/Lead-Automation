import { bookingEventId, calendarKeyOf, formatSlotLabel, type CalendarResolver } from "@repo/agent";
import {
  and,
  cancelScheduledFor,
  eq,
  lt,
  queueOutboundMessage,
  scheduleReminders,
  schema as s,
  sql,
  type Database,
} from "@repo/db";
import type { Logger } from "@repo/shared/logger";

export interface ReconcileDeps {
  db: Database;
  calendars: CalendarResolver;
  logger: Logger;
  now?: () => Date;
}

/** Pending this long means the booking turn ended without knowing the provider's answer. */
const SETTLE_SECS = 120;
/** After this long without finding the booking at the provider, give the time back. */
const GIVE_UP_MS = 15 * 60_000;
const BATCH = 20;
const EVERY_MS = 60_000;

export type ReconcileResult = "confirmed" | "released" | "waiting" | "error";

/**
 * Settles appointments left `pending` by an unknown-outcome calendar write (a Cal.com booking that
 * timed out). Finds the booking at the provider by our event id: found → confirm, schedule
 * reminders and tell the lead; not found after a grace period → release the time and tell the lead.
 * A Cal.com webhook may confirm it first; then this finds nothing pending.
 */
export async function reconcilePending(deps: ReconcileDeps): Promise<Record<string, ReconcileResult>> {
  const now = deps.now?.() ?? new Date();
  // Committed pending rows only (an agent turn in flight holds its row uncommitted).
  const due = await deps.db.withSystem((tx) =>
    tx
      .select({ id: s.appointments.id, orgId: s.appointments.organizationId })
      .from(s.appointments)
      .where(
        and(
          eq(s.appointments.status, "pending"),
          lt(s.appointments.createdAt, sql`now() - make_interval(secs => ${SETTLE_SECS})`),
        ),
      )
      .orderBy(s.appointments.createdAt)
      .limit(BATCH),
  );
  const out: Record<string, ReconcileResult> = {};
  for (const d of due) {
    try {
      out[d.id] = await reconcileOne(deps, d.orgId, d.id, now);
    } catch (err) {
      deps.logger.warn({ err, appointmentId: d.id }, "reconcile failed; will retry");
      out[d.id] = "error";
    }
  }
  return out;
}

async function reconcileOne(
  deps: ReconcileDeps,
  orgId: string,
  id: string,
  now: Date,
): Promise<ReconcileResult> {
  return deps.db.withTenant(orgId, async (tx) => {
    const [a] = await tx
      .select()
      .from(s.appointments)
      .where(and(eq(s.appointments.id, id), eq(s.appointments.status, "pending")))
      .for("update", { skipLocked: true });
    if (!a) return "waiting";

    const rows = await tx.select().from(s.integrations).where(eq(s.integrations.kind, "calendar"));
    const integration = rows.find(
      (r) => r.status !== "disconnected" && calendarKeyOf(r, orgId) === a.calendarKey,
    );
    const found = integration
      ? await deps.calendars(integration).findEvent(a.calendarKey, bookingEventId(a.idempotencyKey), {
          start: a.startsAt,
          end: a.endsAt,
        })
      : null;

    const [conv] = a.conversationId
      ? await tx.select().from(s.conversations).where(eq(s.conversations.id, a.conversationId))
      : [];
    const label = formatSlotLabel(a.startsAt, a.leadTimezone);
    const tell = async (body: string, kind: string) => {
      if (conv)
        await queueOutboundMessage(tx, {
          organizationId: orgId,
          conversationId: conv.id,
          channel: conv.channel,
          body,
          author: "system",
          idempotencyKey: `reconcile:${a.id}:${kind}`,
        });
    };

    if (found) {
      await tx
        .update(s.appointments)
        .set({ status: "confirmed", providerEventId: found.eventId, updatedAt: now })
        .where(eq(s.appointments.id, a.id));
      if (a.conversationId)
        await scheduleReminders(
          tx,
          {
            organizationId: orgId,
            appointmentId: a.id,
            conversationId: a.conversationId,
            startsAt: a.startsAt,
          },
          now,
        );
      if (a.rescheduledFromId) {
        const [old] = await tx
          .update(s.appointments)
          .set({ status: "rescheduled", updatedAt: now })
          .where(and(eq(s.appointments.id, a.rescheduledFromId), eq(s.appointments.status, "confirmed")))
          .returning();
        await cancelScheduledFor(tx, a.rescheduledFromId);
        if (old?.providerEventId && integration)
          await deps.calendars(integration).cancelEvent(old.calendarKey, old.providerEventId);
      }
      if (conv)
        await tx.update(s.conversations).set({ state: "BOOKED" }).where(eq(s.conversations.id, conv.id));
      await tell(`You're confirmed for ${label}. We'll send a reminder before then.`, "confirmed");
      return "confirmed";
    }

    if (integration && now.getTime() - a.createdAt.getTime() < GIVE_UP_MS) return "waiting";
    await tx
      .update(s.appointments)
      .set({ status: "cancelled", cancelReason: "provider_error", updatedAt: now })
      .where(eq(s.appointments.id, a.id));
    await tell(
      `Sorry, I couldn't lock in ${label} on the calendar. Reply and I'll find you another time.`,
      "released",
    );
    deps.logger.warn({ appointmentId: a.id }, "pending booking not found at the provider; released");
    return "released";
  });
}

export function startReconciler(deps: ReconcileDeps) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    reconcilePending(deps)
      .catch((err) => deps.logger.error({ err }, "reconcile sweep failed"))
      .finally(() => (running = false));
  }, EVERY_MS);
  return async () => {
    clearInterval(timer);
    while (running) await new Promise((r) => setTimeout(r, 20));
  };
}
