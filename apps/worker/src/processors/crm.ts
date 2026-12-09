import { desc, eq, schema as s, type CrmSyncPayload, type Database } from "@repo/db";
import {
  HubspotAuthError,
  HubspotCrm,
  MockCrm,
  type CrmAdapter,
  type CrmMeetingInput,
  type CrmStage,
} from "@repo/integrations";
import { FatalError } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";

type IntegrationRow = typeof s.integrations.$inferSelect;

export interface CrmDeps {
  db: Database;
  logger: Logger;
  /** Builds the adapter for a tenant's CRM integration. */
  crmFor: (row: IntegrationRow) => CrmAdapter;
}

/** HubSpot connection settings kept in `integrations.config` (non-secret). */
export interface HubspotConfig {
  portalId: number;
  pipelineId: string;
  stageIds: Record<CrmStage, string>;
  ownerId?: string;
}

/** The default resolver: HubSpot with the stored service key, or one shared in-memory mock. */
export function crmResolver(opts: {
  secret: (row: IntegrationRow) => { serviceKey: string };
  fetch?: typeof fetch;
  hubspotBaseUrl?: string;
}): (row: IntegrationRow) => CrmAdapter {
  const mock = new MockCrm();
  return (row) => {
    if (row.provider === "mock") return mock;
    if (row.provider !== "hubspot") throw new FatalError(`unsupported CRM provider ${row.provider}`);
    const c = row.config as unknown as HubspotConfig;
    return new HubspotCrm({
      token: opts.secret(row).serviceKey,
      pipelineId: c.pipelineId,
      stageIds: c.stageIds,
      ownerId: c.ownerId,
      fetch: opts.fetch,
      baseUrl: opts.hubspotBaseUrl,
    });
  };
}

/** Our lead stages that move the deal. Earlier stages create only the contact. */
const DEAL_STAGE: Partial<Record<string, CrmStage>> = {
  QUALIFIED: "qualified",
  BOOKING: "qualified",
  BOOKED: "booked",
  DISQUALIFIED: "lost",
};

const MEETING_OUTCOME: Partial<Record<string, CrmMeetingInput["outcome"]>> = {
  confirmed: "SCHEDULED",
  cancelled: "CANCELED",
  rescheduled: "RESCHEDULED",
  completed: "COMPLETED",
  no_show: "NO_SHOW",
};

/**
 * Syncs one `crm_upsert` outbox row. It reads the lead's current state (not a snapshot), so a late
 * or repeated row is harmless: contact and deal are upserts. Ids are saved after each call, so a
 * retry doesn't create a second deal or meeting. Notes are append-only: a crash right after the
 * note call can add it twice on retry.
 */
export async function processCrmSync(
  deps: CrmDeps,
  orgId: string,
  outboxId: string,
  attempt: { isLast: boolean },
): Promise<{ status: string }> {
  const ctx = await deps.db.withTenant(orgId, async (tx) => {
    const [ob] = await tx.select().from(s.outbox).where(eq(s.outbox.id, outboxId));
    if (!ob || ob.status === "done" || ob.status === "dead") return { skip: ob?.status ?? "missing" };
    if (ob.kind !== "crm_upsert") throw new FatalError(`not a CRM sync: ${ob.kind}`);
    const p = ob.payload as CrmSyncPayload;
    const [integration] = await tx
      .select()
      .from(s.integrations)
      .where(eq(s.integrations.kind, "crm"))
      .orderBy(s.integrations.createdAt)
      .limit(1);
    if (!integration || integration.status !== "connected") return { skip: "no connected CRM" };

    const [appt] = p.appointmentId
      ? await tx.select().from(s.appointments).where(eq(s.appointments.id, p.appointmentId))
      : [];
    const [handoff] = p.handoffId
      ? await tx
          .select({ h: s.handoffs, leadId: s.conversations.leadId })
          .from(s.handoffs)
          .innerJoin(s.conversations, eq(s.conversations.id, s.handoffs.conversationId))
          .where(eq(s.handoffs.id, p.handoffId))
      : [];
    const leadId = p.leadId ?? appt?.leadId ?? handoff?.leadId;
    const [lead] = leadId ? await tx.select().from(s.leads).where(eq(s.leads.id, leadId)) : [];
    if (!lead) return { skip: "lead deleted" };
    if (lead.isSandbox) return { skip: "sandbox lead" };
    const [rule] = appt
      ? await tx.select().from(s.bookingRules).where(eq(s.bookingRules.id, appt.bookingRuleId))
      : [];
    const [settings] = await tx
      .select({ businessName: s.agentSettings.businessName })
      .from(s.agentSettings)
      .limit(1);

    let note: string | undefined;
    if (handoff) {
      const recent = await tx
        .select({ direction: s.messages.direction, author: s.messages.author, body: s.messages.body })
        .from(s.messages)
        .where(eq(s.messages.conversationId, handoff.h.conversationId))
        .orderBy(desc(s.messages.createdAt))
        .limit(6);
      note = [
        `Handed to staff by the AI assistant (${handoff.h.reason.replace(/_/g, " ")}).`,
        handoff.h.detail ? `Detail: ${handoff.h.detail}` : "",
        "",
        ...recent
          .reverse()
          .map((m) => `${m.direction === "in" ? "Lead" : m.author === "human" ? "Staff" : "AI"}: ${m.body}`),
      ]
        .filter((l, i) => l !== "" || i > 1)
        .join("\n");
    }
    return {
      integration,
      lead,
      appt,
      rule,
      note,
      at: handoff?.h.createdAt,
      business: settings?.businessName,
    };
  });
  if ("skip" in ctx) {
    await finish(deps, orgId, outboxId, "done", ctx.skip);
    return { status: `skipped: ${ctx.skip}` };
  }

  const { lead, appt } = ctx;
  const save = (set: Partial<typeof s.leads.$inferInsert>) =>
    deps.db.withTenant(orgId, (tx) => tx.update(s.leads).set(set).where(eq(s.leads.id, lead.id)));

  try {
    const crm = deps.crmFor(ctx.integration);
    const [firstName, ...rest] = (lead.name ?? "").trim().split(/\s+/);
    const { contactId } = await crm.upsertContact({
      externalId: lead.id,
      contactId: lead.crmContactId,
      email: lead.email,
      phone: lead.phone,
      firstName: firstName || null,
      lastName: rest.join(" ") || null,
    });
    if (contactId !== lead.crmContactId) await save({ crmContactId: contactId });

    const stage = DEAL_STAGE[lead.stage];
    if (stage) {
      const who = lead.name ?? lead.phone ?? lead.email ?? "Lead";
      const { dealId } = await crm.upsertDeal({
        contactId,
        dealId: lead.crmDealId,
        name: `${who}${ctx.business ? ` - ${ctx.business}` : ""}`,
        stage,
      });
      if (dealId !== lead.crmDealId) await save({ crmDealId: dealId });
    }

    const outcome = appt ? MEETING_OUTCOME[appt.status] : undefined;
    if (appt && outcome) {
      const { meetingId } = await crm.upsertMeeting({
        contactId,
        meetingId: appt.crmMeetingId,
        title: `${ctx.rule?.meetingType ?? "Appointment"} with ${lead.name ?? lead.phone ?? lead.email ?? "lead"}`,
        start: appt.startsAt,
        end: appt.endsAt,
        outcome,
        body: "Booked by the AI assistant.",
      });
      if (meetingId !== appt.crmMeetingId)
        await deps.db.withTenant(orgId, (tx) =>
          tx.update(s.appointments).set({ crmMeetingId: meetingId }).where(eq(s.appointments.id, appt.id)),
        );
    }

    if (ctx.note) await crm.addNote({ contactId, body: ctx.note, at: ctx.at ?? new Date() });
  } catch (err) {
    if (err instanceof HubspotAuthError) {
      // The key was revoked or lacks scopes: stop syncing until the owner reconnects.
      await deps.db.withTenant(orgId, (tx) =>
        tx
          .update(s.integrations)
          .set({ status: "error", updatedAt: new Date() })
          .where(eq(s.integrations.id, ctx.integration.id)),
      );
      await finish(deps, orgId, outboxId, "dead", err.message);
      deps.logger.warn({ orgId, err: err.message }, "CRM credentials rejected; integration marked error");
      return { status: "auth_error" };
    }
    if (err instanceof FatalError || attempt.isLast) {
      await finish(deps, orgId, outboxId, "dead", (err as Error).message);
      if (err instanceof FatalError) {
        deps.logger.warn({ orgId, outboxId, err: err.message }, "CRM sync failed permanently");
        return { status: "failed" };
      }
    }
    throw err;
  }
  await finish(deps, orgId, outboxId, "done");
  return { status: "synced" };
}

async function finish(
  deps: CrmDeps,
  orgId: string,
  outboxId: string,
  status: "done" | "dead",
  note?: string,
) {
  await deps.db.withTenant(orgId, (tx) =>
    tx
      .update(s.outbox)
      .set({ status, lastError: note ?? null })
      .where(eq(s.outbox.id, outboxId)),
  );
}
