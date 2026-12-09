import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as s from "../schema";
import { seed } from "../seed";

/** Creates a tenant with at least one row in every tenant-scoped table. Runs as migrator. */
export async function createFullTenant(migratorUrl: string, slug: string, smsNumber: string) {
  const { orgId, ownerId } = await seed(migratorUrl, {
    slug,
    name: slug,
    ownerEmail: `owner@${slug}.test`,
    smsNumber,
  });
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  try {
    const [rule] = await db.select().from(s.bookingRules).where(eq(s.bookingRules.organizationId, orgId));
    const [lead] = await db
      .insert(s.leads)
      .values({
        organizationId: orgId,
        name: `${slug} lead`,
        phone: smsNumber.replace(/00$/, "77"),
        email: `lead@${slug}.test`,
      })
      .returning();
    const [conv] = await db
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms" })
      .returning();
    const [run] = await db
      .insert(s.agentRuns)
      .values({
        organizationId: orgId,
        conversationId: conv!.id,
        trigger: "new_lead",
        provider: "mock",
        model: "mock",
        promptVersion: "test",
        stateBefore: "NEW",
      })
      .returning();
    await db.insert(s.messages).values({
      organizationId: orgId,
      conversationId: conv!.id,
      direction: "in",
      channel: "sms",
      author: "lead",
      body: `hello from ${slug}`,
      providerId: `SM-${slug}`,
      status: "received",
    });
    await db.insert(s.mockMessages).values({
      organizationId: orgId,
      providerId: `MOCK-${slug}`,
      idempotencyKey: `idem-${slug}`,
      channel: "sms",
      to: smsNumber.replace(/00$/, "77"),
      from: smsNumber,
      body: `hi from ${slug}`,
    });
    await db.insert(s.toolCalls).values({
      organizationId: orgId,
      agentRunId: run!.id,
      seq: 1,
      name: "get_business_info",
      input: {},
      status: "ok",
    });
    await db
      .insert(s.handoffs)
      .values({ organizationId: orgId, conversationId: conv!.id, reason: "requested_human" });
    await db.insert(s.consentRecords).values({
      organizationId: orgId,
      leadId: lead!.id,
      channel: "sms",
      action: "granted",
      source: "test form",
    });
    const start = new Date("2030-01-07T15:00:00Z");
    const [appt] = await db
      .insert(s.appointments)
      .values({
        organizationId: orgId,
        leadId: lead!.id,
        conversationId: conv!.id,
        bookingRuleId: rule!.id,
        calendarKey: `mock:${slug}`,
        startsAt: start,
        endsAt: new Date(start.getTime() + 30 * 60_000),
        leadTimezone: "America/Chicago",
        idempotencyKey: `appt-${slug}`,
      })
      .returning();
    await db.insert(s.scheduledJobs).values({
      organizationId: orgId,
      conversationId: conv!.id,
      appointmentId: appt!.id,
      kind: "reminder_24h",
      runAt: new Date(start.getTime() - 86_400_000),
      dedupeKey: `reminder-${slug}`,
    });
    await db.insert(s.outbox).values({
      organizationId: orgId,
      kind: "send_message",
      payload: { to: "x" },
      idempotencyKey: `ob-${slug}`,
    });
    await db
      .insert(s.webhookEvents)
      .values({ organizationId: orgId, provider: "twilio", providerEventId: `SM-${slug}`, payload: {} });
    await db.insert(s.auditLog).values({
      organizationId: orgId,
      actorUserId: ownerId,
      action: "test",
      targetType: "lead",
      targetId: lead!.id,
    });
    await db.insert(s.usageLedger).values({ organizationId: orgId, period: "2030-01" });
    await db.insert(s.invitations).values({
      organizationId: orgId,
      email: `invitee@${slug}.test`,
      role: "admin",
      inviterId: ownerId,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    return { orgId, ownerId, leadId: lead!.id, conversationId: conv!.id, bookingRuleId: rule!.id };
  } finally {
    await client.end();
  }
}
