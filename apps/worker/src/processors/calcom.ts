import {
  and,
  cancelScheduledFor,
  eq,
  inArray,
  scheduleReminders,
  schema as s,
  type Database,
} from "@repo/db";
import { FatalError } from "@repo/shared";

type WebhookEvent = typeof s.webhookEvents.$inferSelect;
type Outcome = { status: "processed" | "ignored"; organizationId?: string; reason?: string };

/** The parts of a Cal.com webhook payload we use (BOOKING_CREATED / RESCHEDULED / CANCELLED). */
interface CalcomPayload {
  triggerEvent?: string;
  payload?: {
    uid?: string;
    startTime?: string;
    endTime?: string;
    rescheduleUid?: string;
    cancellationReason?: string;
    metadata?: Record<string, string>;
  };
}

const LIVE = ["pending", "confirmed"] as const;

/**
 * Applies a booking change made in Cal.com (by the lead from Cal.com's emails, or by staff) to our
 * appointments, so reminders follow the real booking. Bookings the agent didn't make are ignored:
 * Cal.com owns availability, so they already block those times for the agent.
 */
export async function processCalcomEvent(db: Database, e: WebhookEvent, now = new Date()): Promise<Outcome> {
  if (!e.organizationId) throw new FatalError("calcom event without organization");
  const orgId = e.organizationId;
  const body = e.payload as CalcomPayload;
  const p = body.payload ?? {};
  if (!p.uid) return { status: "ignored", organizationId: orgId, reason: "no booking uid" };
  const uid = p.uid;

  return db.withTenant(orgId, async (tx) => {
    const byUid = async (id: string) =>
      (
        await tx
          .select()
          .from(s.appointments)
          .where(and(eq(s.appointments.providerEventId, id), inArray(s.appointments.status, [...LIVE])))
          .for("update")
      )[0];

    switch (body.triggerEvent) {
      case "BOOKING_CANCELLED": {
        const appt = await byUid(uid);
        if (!appt)
          return { status: "ignored", organizationId: orgId, reason: "not an active booking of ours" };
        await tx
          .update(s.appointments)
          .set({ status: "cancelled", cancelReason: "cancelled_in_calcom", updatedAt: now })
          .where(eq(s.appointments.id, appt.id));
        await cancelScheduledFor(tx, appt.id);
        return { status: "processed", organizationId: orgId };
      }

      case "BOOKING_RESCHEDULED": {
        const old = p.rescheduleUid ? await byUid(p.rescheduleUid) : undefined;
        if (!old)
          return { status: "ignored", organizationId: orgId, reason: "rescheduled booking is not ours" };
        const startsAt = new Date(p.startTime ?? "");
        const endsAt = new Date(p.endTime ?? "");
        if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()))
          throw new FatalError("calcom reschedule without valid times");
        await tx
          .update(s.appointments)
          .set({ status: "rescheduled", updatedAt: now })
          .where(eq(s.appointments.id, old.id));
        await cancelScheduledFor(tx, old.id);
        const [appt] = await tx
          .insert(s.appointments)
          .values({
            organizationId: orgId,
            leadId: old.leadId,
            conversationId: old.conversationId,
            bookingRuleId: old.bookingRuleId,
            calendarKey: old.calendarKey,
            startsAt,
            endsAt,
            leadTimezone: old.leadTimezone,
            status: "confirmed",
            providerEventId: uid,
            idempotencyKey: `calcom:${uid}`,
            rescheduledFromId: old.id,
          })
          .returning({ id: s.appointments.id });
        if (old.conversationId)
          await scheduleReminders(
            tx,
            { organizationId: orgId, appointmentId: appt!.id, conversationId: old.conversationId, startsAt },
            now,
          );
        return { status: "processed", organizationId: orgId };
      }

      case "BOOKING_CREATED": {
        // Ours, still pending after an unknown outcome: this confirms it (the reconciler would too).
        const ourId = p.metadata?.ourEventId;
        if (!ourId)
          return { status: "ignored", organizationId: orgId, reason: "booking not made by the agent" };
        const startsAt = new Date(p.startTime ?? "");
        const [pending] = await tx
          .select()
          .from(s.appointments)
          .where(and(eq(s.appointments.status, "pending"), eq(s.appointments.startsAt, startsAt)))
          .for("update");
        if (!pending) return { status: "ignored", organizationId: orgId, reason: "already confirmed" };
        await tx
          .update(s.appointments)
          .set({ status: "confirmed", providerEventId: uid, updatedAt: now })
          .where(eq(s.appointments.id, pending.id));
        if (pending.conversationId)
          await scheduleReminders(
            tx,
            {
              organizationId: orgId,
              appointmentId: pending.id,
              conversationId: pending.conversationId,
              startsAt,
            },
            now,
          );
        return { status: "processed", organizationId: orgId };
      }

      default:
        return { status: "ignored", organizationId: orgId, reason: `trigger ${body.triggerEvent ?? "none"}` };
    }
  });
}
