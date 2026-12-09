import {
  and,
  eq,
  cancelFollowUps,
  queueCrmSync,
  inArray,
  openHandoff,
  queueOutboundMessage,
  schema as s,
  sql,
  type Database,
  type TenantTx,
} from "@repo/db";
import {
  classifyKeyword,
  normalizeLead,
  normalizeMock,
  normalizeResend,
  normalizeTwilioInbound,
  normalizeTwilioStatus,
  type NormalizedEvent,
} from "@repo/integrations";
import type { Producer } from "@repo/queue";
import { FatalError, RetryableError, type Channel, type MessageStatus } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";
import { processCalcomEvent } from "./calcom";

export interface IngestDeps {
  db: Database;
  producer: Producer;
  logger: Logger;
  /** Fetches the text body of a received email (Resend webhooks carry metadata only). */
  fetchInboundEmail?: (emailId: string) => Promise<string>;
  /** True when the provider for this channel answers STOP/START/HELP itself (Twilio Advanced Opt-Out). */
  providerHandlesKeywords: (channel: Channel) => boolean;
}

type WebhookEvent = typeof s.webhookEvents.$inferSelect;
type Outcome = { status: "processed" | "ignored" | "failed"; organizationId?: string; reason?: string };

/** Delay before the first agent run for a brand-new lead (the 60 s promise starts here). */
const NEW_LEAD_AGENT_DELAY_MS = 500;

/**
 * ingest: turns one stored webhook event into domain rows. Idempotent: every effect is keyed on
 * the provider's message id (unique index), so a retry or a replay never double-processes.
 */
export async function processIngest(deps: IngestDeps, webhookEventId: string, attempt: { isLast: boolean }) {
  const [event] = await deps.db.withSystem((tx) =>
    tx.select().from(s.webhookEvents).where(eq(s.webhookEvents.id, webhookEventId)).limit(1),
  );
  if (!event) throw new FatalError(`webhook event ${webhookEventId} not found`);
  if (event.status === "processed" || event.status === "ignored") return { skipped: true };

  let outcome: Outcome;
  try {
    if (event.provider.startsWith("calcom:")) {
      outcome = await processCalcomEvent(deps.db, event);
    } else {
      const normalized = await normalize(deps, event);
      outcome = await handle(deps, event, normalized, attempt);
    }
  } catch (err) {
    if (err instanceof FatalError || attempt.isLast) {
      await mark(deps, event.id, { status: "failed", reason: (err as Error).message });
    }
    throw err;
  }
  await mark(deps, event.id, outcome);
  return outcome;
}

async function mark(deps: IngestDeps, id: string, o: Outcome) {
  await deps.db.withSystem((tx) =>
    tx
      .update(s.webhookEvents)
      .set({
        status: o.status,
        organizationId: o.organizationId ?? sql`organization_id`,
        error: o.reason ?? null,
        processedAt: new Date(),
      })
      .where(eq(s.webhookEvents.id, id)),
  );
}

async function normalize(deps: IngestDeps, e: WebhookEvent): Promise<NormalizedEvent> {
  const p = e.payload as Record<string, string>;
  if (e.provider === "twilio")
    return e.eventType === "status" ? normalizeTwilioStatus(p) : normalizeTwilioInbound(p);
  if (e.provider === "mock") return normalizeMock(e.payload);
  if (e.provider === "resend") {
    if (e.eventType !== "email.received") return normalizeResend(e.payload);
    const emailId = (e.payload as { data?: { email_id?: string } }).data?.email_id;
    if (!emailId) return { kind: "ignored", reason: "email.received without email_id" };
    if (!deps.fetchInboundEmail) throw new FatalError("email provider cannot fetch inbound emails");
    return normalizeResend(e.payload, await deps.fetchInboundEmail(emailId));
  }
  if (e.provider.startsWith("lead:")) {
    if (!e.organizationId) throw new FatalError("lead event without organization");
    return normalizeLead(e.provider.slice(5), e.payload);
  }
  return { kind: "ignored", reason: `unknown provider ${e.provider}` };
}

async function handle(
  deps: IngestDeps,
  e: WebhookEvent,
  n: NormalizedEvent,
  attempt: { isLast: boolean },
): Promise<Outcome> {
  switch (n.kind) {
    case "ignored":
      return { status: "ignored", reason: n.reason };
    case "status_update":
      return handleStatus(deps, n, attempt);
    case "inbound_message":
      return handleInbound(deps, n);
    case "new_lead":
      return handleNewLead(deps, e, n);
  }
}

// ---------------------------------------------------------------------------------------------
// Delivery status

const RANK: Record<MessageStatus, number> = {
  received: 0,
  queued: 1,
  sending: 2,
  unknown: 2,
  sent: 3,
  delivered: 4,
  failed: 5,
};

async function handleStatus(
  deps: IngestDeps,
  n: Extract<NormalizedEvent, { kind: "status_update" }>,
  attempt: { isLast: boolean },
): Promise<Outcome> {
  // Locate the tenant (status callbacks don't say who they belong to).
  const [hit] = await deps.db.withSystem((tx) =>
    tx
      .select({ id: s.messages.id, organizationId: s.messages.organizationId })
      .from(s.messages)
      .where(and(eq(s.messages.channel, n.channel), eq(s.messages.providerId, n.providerMessageId)))
      .limit(1),
  );
  if (!hit) {
    // The callback can beat dispatch's commit of the provider id. Retry a few times, then give up.
    if (attempt.isLast) return { status: "ignored", reason: "message not found" };
    throw new RetryableError("message for status callback not found yet", { retryAfterMs: 2_000 });
  }
  await deps.db.withTenant(hit.organizationId, async (tx) => {
    const [m] = await tx
      .select({ status: s.messages.status })
      .from(s.messages)
      .where(eq(s.messages.id, hit.id))
      .for("update");
    // Only move forward: a late "sent" must not overwrite "delivered"; "failed" never overwrites "delivered".
    if (!m || RANK[n.status] <= RANK[m.status] || (n.status === "failed" && m.status === "delivered")) return;
    await tx
      .update(s.messages)
      .set({ status: n.status, errorCode: n.errorCode ?? null })
      .where(eq(s.messages.id, hit.id));
  });
  return { status: "processed", organizationId: hit.organizationId };
}

// ---------------------------------------------------------------------------------------------
// Inbound message

async function handleInbound(
  deps: IngestDeps,
  n: Extract<NormalizedEvent, { kind: "inbound_message" }>,
): Promise<Outcome> {
  const [route] = await deps.db.withSystem((tx) =>
    tx
      .select({ organizationId: s.channelAddresses.organizationId })
      .from(s.channelAddresses)
      .where(
        and(
          // WhatsApp traffic arrives on the tenant's SMS-capable number unless a WhatsApp sender is set.
          inArray(s.channelAddresses.channel, n.channel === "whatsapp" ? ["whatsapp", "sms"] : [n.channel]),
          eq(sql`lower(${s.channelAddresses.address})`, n.to.toLowerCase()),
        ),
      )
      .orderBy(sql`${s.channelAddresses.channel} = ${n.channel} desc`)
      .limit(1),
  );
  if (!route) return { status: "ignored", reason: `no tenant owns ${n.channel} address` };
  const orgId = route.organizationId;

  const result = await deps.db.withTenant(orgId, async (tx) => {
    const lead = await upsertLead(
      tx,
      orgId,
      n.channel === "email" ? { email: n.from } : { phone: n.from },
      n.senderName,
    );
    const conv = await upsertConversation(tx, orgId, lead.id, n.channel);
    const [msg] = await tx
      .insert(s.messages)
      .values({
        organizationId: orgId,
        conversationId: conv.id,
        direction: "in",
        channel: n.channel,
        author: "lead",
        body: n.body,
        subject: n.subject,
        providerId: n.providerMessageId,
        status: "received",
      })
      .onConflictDoNothing()
      .returning({ id: s.messages.id });
    if (!msg) return { duplicate: true } as const;

    await tx
      .update(s.conversations)
      .set({ lastInboundAt: new Date() })
      .where(eq(s.conversations.id, conv.id));
    // The lead wrote: pending nudges are moot (the agent turn schedules new ones after replying).
    await cancelFollowUps(tx, conv.id);

    const keyword = classifyKeyword(n.body);
    if (keyword) {
      await handleKeyword(deps, tx, { orgId, lead, conv, channel: n.channel, keyword, messageId: msg.id });
      // Keywords are handled entirely in code; the agent never sees them.
      await tx.update(s.messages).set({ processedAt: new Date() }).where(eq(s.messages.id, msg.id));
      return { runAgent: false } as const;
    }
    const optedOut = lead.optedOutAt !== null;
    return { runAgent: !optedOut && conv.control === "ai", convId: conv.id } as const;
  });

  if ("runAgent" in result && result.runAgent) await deps.producer.agent(orgId, result.convId, "inbound");
  return {
    status: "processed",
    organizationId: orgId,
    reason: "duplicate" in result ? "duplicate" : undefined,
  };
}

type Lead = typeof s.leads.$inferSelect;
type Conversation = typeof s.conversations.$inferSelect;

async function handleKeyword(
  deps: IngestDeps,
  tx: TenantTx,
  a: {
    orgId: string;
    lead: Lead;
    conv: Conversation;
    channel: Channel;
    keyword: "opt_out" | "opt_in" | "help";
    messageId: string;
  },
) {
  const [settings] = await tx.select({ name: s.agentSettings.businessName }).from(s.agentSettings).limit(1);
  const business = settings?.name ?? "We";
  const reply = async (body: string) => {
    if (deps.providerHandlesKeywords(a.channel)) return; // the carrier-level reply already went out
    await queueOutboundMessage(tx, {
      organizationId: a.orgId,
      conversationId: a.conv.id,
      channel: a.channel,
      body,
      author: "system",
      allowOptedOut: true,
      idempotencyKey: `keyword:${a.messageId}`,
    });
  };

  if (a.keyword === "opt_out") {
    if (a.lead.optedOutAt) return; // repeated STOP: carriers expect a single confirmation
    await tx
      .update(s.leads)
      .set({ optedOutAt: new Date(), stage: "OPTED_OUT" })
      .where(eq(s.leads.id, a.lead.id));
    // One STOP silences the lead everywhere: the conservative reading for a small business.
    await tx.update(s.conversations).set({ state: "OPTED_OUT" }).where(eq(s.conversations.leadId, a.lead.id));
    await tx.insert(s.consentRecords).values({
      organizationId: a.orgId,
      leadId: a.lead.id,
      channel: a.channel,
      action: "revoked",
      source: "keyword",
      evidence: a.messageId,
    });
    await reply(
      `${business}: you're unsubscribed and won't get more messages from us. Reply START to resubscribe.`,
    );
    deps.logger.info({ leadId: a.lead.id, channel: a.channel }, "lead opted out");
  } else if (a.keyword === "opt_in") {
    if (!a.lead.optedOutAt) return; // "YES"/"START" from a subscribed lead is ordinary text
    await tx.update(s.leads).set({ optedOutAt: null, stage: "ENGAGED" }).where(eq(s.leads.id, a.lead.id));
    await tx
      .update(s.conversations)
      .set({ state: "ENGAGED" })
      .where(and(eq(s.conversations.leadId, a.lead.id), eq(s.conversations.state, "OPTED_OUT")));
    await tx.insert(s.consentRecords).values({
      organizationId: a.orgId,
      leadId: a.lead.id,
      channel: a.channel,
      action: "granted",
      source: "keyword",
      evidence: a.messageId,
    });
    await reply(`${business}: you're resubscribed. Reply STOP to opt out at any time.`);
  } else {
    await reply(`${business}: reply STOP to opt out, START to resubscribe. Msg & data rates may apply.`);
  }
}

// ---------------------------------------------------------------------------------------------
// New lead (form, widget, webhook)

async function handleNewLead(
  deps: IngestDeps,
  e: WebhookEvent,
  n: Extract<NormalizedEvent, { kind: "new_lead" }>,
): Promise<Outcome> {
  const orgId = e.organizationId!;
  const sourceId = e.provider.slice(5);
  const result = await deps.db.withTenant(orgId, async (tx) => {
    const [source] = await tx.select().from(s.leadSources).where(eq(s.leadSources.id, sourceId)).limit(1);
    if (!source) return { ignored: "lead source deleted" } as const;

    const lead = await upsertLead(tx, orgId, { phone: n.phone, email: n.email }, n.name, {
      sourceId,
      fields: n.fields,
    });
    const consented = n.consent !== undefined || (await hasGrantedConsent(tx, lead.id));

    const channel = pickChannel(source.preferredChannel, lead, consented);
    if (!channel) return { ignored: "no contact channel" } as const;
    const conv = await upsertConversation(tx, orgId, lead.id, channel);

    const [marker] = await tx
      .insert(s.messages)
      .values({
        organizationId: orgId,
        conversationId: conv.id,
        direction: "in",
        channel,
        author: n.message ? "lead" : "system",
        body: n.message || `New lead from ${source.name}`,
        providerId: `lead:${e.id}`,
        status: "received",
      })
      .onConflictDoNothing()
      .returning({ id: s.messages.id });
    if (!marker) return { duplicate: true } as const;

    if (n.consent && lead.phone) {
      for (const ch of ["sms", "whatsapp"] as const) {
        await tx.insert(s.consentRecords).values({
          organizationId: orgId,
          leadId: lead.id,
          channel: ch,
          action: "granted",
          source: n.consent.pageUrl ?? source.name,
          evidence: n.consent.text,
        });
      }
    }
    const phoneWithoutConsent = channel !== "email" && !consented;
    if (phoneWithoutConsent) {
      await openHandoff(tx, {
        organizationId: orgId,
        conversationId: conv.id,
        reason: "unanswerable",
        detail: "New lead has a phone number but no SMS consent and no email. Contact them manually.",
      });
    }
    const runAgent = !phoneWithoutConsent && lead.optedOutAt === null && conv.control === "ai";
    return { runAgent, convId: conv.id } as const;
  });

  if ("ignored" in result) return { status: "ignored", organizationId: orgId, reason: result.ignored };
  if ("duplicate" in result) return { status: "processed", organizationId: orgId, reason: "duplicate" };
  if (result.runAgent) await deps.producer.agent(orgId, result.convId, "new_lead", NEW_LEAD_AGENT_DELAY_MS);
  return { status: "processed", organizationId: orgId };
}

/**
 * Text only with consent (TCPA). Preferred phone channel if we may text; else email; else the
 * phone channel anyway, so the conversation exists for staff (the agent won't run).
 */
function pickChannel(preferred: Channel, lead: Lead, consented: boolean): Channel | null {
  const phoneChannel: Channel = preferred === "email" ? "sms" : preferred;
  if (preferred !== "email" && lead.phone && consented) return preferred;
  if (lead.email) return "email";
  if (lead.phone) return phoneChannel;
  return null;
}

async function hasGrantedConsent(tx: TenantTx, leadId: string) {
  const [last] = await tx
    .select({ action: s.consentRecords.action })
    .from(s.consentRecords)
    .where(and(eq(s.consentRecords.leadId, leadId), inArray(s.consentRecords.channel, ["sms", "whatsapp"])))
    .orderBy(sql`${s.consentRecords.at} desc`)
    .limit(1);
  return last?.action === "granted";
}

// ---------------------------------------------------------------------------------------------
// Upserts (race-safe: insert ... on conflict do nothing, then read)

async function upsertLead(
  tx: TenantTx,
  orgId: string,
  contact: { phone?: string; email?: string },
  name?: string,
  extra: { sourceId?: string; fields?: Record<string, unknown> } = {},
): Promise<Lead> {
  const find = async () => {
    if (contact.phone) {
      const [byPhone] = await tx.select().from(s.leads).where(eq(s.leads.phone, contact.phone)).limit(1);
      if (byPhone) return byPhone;
    }
    if (contact.email) {
      const [byEmail] = await tx
        .select()
        .from(s.leads)
        .where(eq(sql`lower(${s.leads.email})`, contact.email.toLowerCase()))
        .limit(1);
      if (byEmail) return byEmail;
    }
    return undefined;
  };

  let lead = await find();
  if (!lead) {
    await tx
      .insert(s.leads)
      .values({
        organizationId: orgId,
        name: name ?? null,
        phone: contact.phone ?? null,
        email: contact.email ?? null,
        sourceId: extra.sourceId,
        fields: extra.fields ?? {},
      })
      .onConflictDoNothing();
    lead = await find();
    if (!lead) throw new RetryableError("lead upsert raced; retrying");
    await queueCrmSync(tx, { organizationId: orgId, leadId: lead.id, key: `lead:${lead.id}:new` });
    return lead;
  }

  // Fill in what we didn't know, never overwrite what we did.
  const patch: Partial<typeof s.leads.$inferInsert> = {};
  if (!lead.name && name) patch.name = name;
  if (!lead.sourceId && extra.sourceId) patch.sourceId = extra.sourceId;
  if (extra.fields && Object.keys(extra.fields).length) patch.fields = { ...extra.fields, ...lead.fields };
  if (!lead.phone && contact.phone) {
    const [taken] = await tx
      .select({ id: s.leads.id })
      .from(s.leads)
      .where(eq(s.leads.phone, contact.phone))
      .limit(1);
    if (!taken) patch.phone = contact.phone;
  }
  if (!lead.email && contact.email) {
    const [taken] = await tx
      .select({ id: s.leads.id })
      .from(s.leads)
      .where(eq(sql`lower(${s.leads.email})`, contact.email.toLowerCase()))
      .limit(1);
    if (!taken) patch.email = contact.email;
  }
  if (Object.keys(patch).length === 0) return lead;
  const [updated] = await tx.update(s.leads).set(patch).where(eq(s.leads.id, lead.id)).returning();
  return updated!;
}

async function upsertConversation(
  tx: TenantTx,
  orgId: string,
  leadId: string,
  channel: Channel,
): Promise<Conversation> {
  await tx.insert(s.conversations).values({ organizationId: orgId, leadId, channel }).onConflictDoNothing();
  const [conv] = await tx
    .select()
    .from(s.conversations)
    .where(and(eq(s.conversations.leadId, leadId), eq(s.conversations.channel, channel)))
    .limit(1);
  return conv!;
}
