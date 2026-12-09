import { and, desc, eq, inArray, schema as s, type Database, type StaffNotification } from "@repo/db";
import type { PlainEmail } from "@repo/integrations";
import { FatalError } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";

export interface NotifyDeps {
  db: Database;
  logger: Logger;
  sendEmail: (e: PlainEmail) => Promise<void>;
  /** Dashboard origin for links; omitted links are left out of the email. */
  webOrigin?: string;
}

const REASON_LABEL: Record<string, string> = {
  requested_human: "asked for a person",
  anger: "sounds upset",
  legal: "raised a legal matter",
  medical: "raised a medical matter",
  low_confidence: "the AI wasn't sure how to answer",
  unanswerable: "needs something the AI can't do",
  budget: "the monthly AI budget is used up",
  error: "the AI failed to reply",
  staff_takeover: "taken over by staff",
};

/**
 * Sends one `notify_staff` outbox row as email. Recipients: the tenant's handoff alert list, or
 * else its owners and admins. SMTP has no idempotency key: a crash between sending and marking the
 * row done can send an alert twice, which is acceptable for an internal alert.
 */
export async function processStaffNotification(
  deps: NotifyDeps,
  orgId: string,
  outboxId: string,
  attempt: { isLast: boolean },
): Promise<{ status: string; sent?: number }> {
  const built = await deps.db.withTenant(orgId, async (tx) => {
    const [ob] = await tx.select().from(s.outbox).where(eq(s.outbox.id, outboxId));
    if (!ob || ob.status === "done" || ob.status === "dead") return { skip: ob?.status ?? "missing" };
    if (ob.kind !== "notify_staff") throw new FatalError(`not a staff notification: ${ob.kind}`);
    const n = ob.payload as unknown as StaffNotification;
    const [settings] = await tx
      .select()
      .from(s.agentSettings)
      .where(eq(s.agentSettings.organizationId, orgId));
    const business = settings?.businessName ?? "your business";

    let subject: string;
    let text: string;
    if (n.event === "handoff") {
      const [row] = await tx
        .select({ h: s.handoffs, conv: s.conversations, lead: s.leads })
        .from(s.handoffs)
        .innerJoin(s.conversations, eq(s.conversations.id, s.handoffs.conversationId))
        .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
        .where(eq(s.handoffs.id, n.handoffId));
      if (!row) return { skip: "handoff deleted" };
      if (row.h.resolvedAt) return { skip: "handoff already resolved" };
      const who = row.lead.name ?? row.lead.phone ?? row.lead.email ?? "A lead";
      const recent = await tx
        .select({ direction: s.messages.direction, author: s.messages.author, body: s.messages.body })
        .from(s.messages)
        .where(eq(s.messages.conversationId, row.conv.id))
        .orderBy(desc(s.messages.createdAt))
        .limit(6);
      const transcript = recent
        .reverse()
        .map((m) => `${m.direction === "in" ? "Lead" : m.author === "human" ? "Staff" : "AI"}: ${m.body}`)
        .join("\n");
      subject = `[${business}] ${who} needs a person: ${REASON_LABEL[row.h.reason] ?? row.h.reason}`;
      text = [
        `${who} (${row.conv.channel}) needs a team member: ${REASON_LABEL[row.h.reason] ?? row.h.reason}.`,
        row.h.detail ? `Detail: ${row.h.detail}` : "",
        "The AI has stopped replying in this conversation until someone hands it back.",
        "",
        "Latest messages:",
        transcript || "(none)",
        "",
        deps.webOrigin ? `Open the conversation: ${deps.webOrigin}/inbox/${row.conv.id}` : "",
        [row.lead.phone, row.lead.email].filter(Boolean).join(" · "),
      ]
        .filter((l, i, a) => l !== "" || a[i - 1] !== "")
        .join("\n");
    } else {
      subject = `[${business}] ${n.percent}% of this month's AI budget is used`;
      text = [
        `Your AI assistant has used ${n.percent}% of its monthly budget for ${n.period}.`,
        "When the budget runs out, new conversations go to your team instead of the AI until next month.",
        deps.webOrigin ? `Raise the budget in Settings: ${deps.webOrigin}/settings` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }

    let to = settings?.handoffNotifyEmails ?? [];
    if (!to.length) {
      const admins = await tx
        .select({ email: s.users.email })
        .from(s.memberships)
        .innerJoin(s.users, eq(s.users.id, s.memberships.userId))
        .where(and(eq(s.memberships.organizationId, orgId), inArray(s.memberships.role, ["owner", "admin"])));
      to = admins.map((a) => a.email);
    }
    return { subject, text, to: [...new Set(to)] };
  });

  if ("skip" in built) {
    await markDone(deps, orgId, outboxId, built.skip);
    return { status: `skipped: ${built.skip}` };
  }
  if (!built.to.length) {
    await markDone(deps, orgId, outboxId, "no recipients");
    deps.logger.warn({ orgId, outboxId }, "staff alert has no recipients");
    return { status: "no_recipients" };
  }
  try {
    for (const to of built.to) await deps.sendEmail({ to, subject: built.subject, text: built.text });
  } catch (err) {
    if (attempt.isLast)
      await deps.db.withTenant(orgId, (tx) =>
        tx
          .update(s.outbox)
          .set({ status: "dead", lastError: (err as Error).message })
          .where(eq(s.outbox.id, outboxId)),
      );
    throw err;
  }
  await markDone(deps, orgId, outboxId);
  return { status: "sent", sent: built.to.length };
}

async function markDone(deps: NotifyDeps, orgId: string, outboxId: string, note?: string) {
  await deps.db.withTenant(orgId, (tx) =>
    tx
      .update(s.outbox)
      .set({ status: "done", lastError: note ?? null })
      .where(eq(s.outbox.id, outboxId)),
  );
}
