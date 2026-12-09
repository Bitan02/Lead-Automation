import { CHANNELS, CONVERSATION_STATES } from "@repo/shared";
import { and, asc, desc, eq, inArray, lt, or, schema, sql, type Database } from "@repo/db";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../plugins/errors";
import type { TenantGuard } from "../plugins/tenant";
import { leadMatches } from "./conversations";

const Lead = z.object({
  id: z.uuid(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  stage: z.enum(CONVERSATION_STATES),
  sourceId: z.uuid().nullable(),
  sourceName: z.string().nullable(),
  fields: z.record(z.string(), z.unknown()),
  optedOut: z.boolean(),
  crmContactId: z.string().nullable(),
  createdAt: z.date(),
});

const LeadDetail = Lead.extend({
  timezone: z.string().nullable(),
  conversations: z.array(
    z.object({
      id: z.uuid(),
      channel: z.enum(CHANNELS),
      state: z.enum(CONVERSATION_STATES),
      control: z.enum(["ai", "human"]),
      updatedAt: z.date(),
    }),
  ),
  appointments: z.array(
    z.object({
      id: z.uuid(),
      startsAt: z.date(),
      endsAt: z.date(),
      status: z.string(),
      meetingType: z.string(),
    }),
  ),
});

const leadSelect = {
  id: schema.leads.id,
  name: schema.leads.name,
  phone: schema.leads.phone,
  email: schema.leads.email,
  stage: schema.leads.stage,
  sourceId: schema.leads.sourceId,
  sourceName: schema.leadSources.name,
  fields: schema.leads.fields,
  optedOutAt: schema.leads.optedOutAt,
  crmContactId: schema.leads.crmContactId,
  createdAt: schema.leads.createdAt,
  timezone: schema.leads.timezone,
};

const toLead = ({
  optedOutAt,
  timezone: _tz,
  ...r
}: { optedOutAt: Date | null; timezone: string | null } & Omit<z.infer<typeof Lead>, "optedOut">) => ({
  ...r,
  optedOut: optedOutAt !== null,
});

export const leadRoutes =
  (deps: { db: Database; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/leads",
      {
        preValidation: deps.requireTenant({ lead: ["read"] }),
        schema: {
          tags: ["leads"],
          summary: "List leads, newest first (cursor pagination)",
          querystring: z.object({
            limit: z.coerce.number().int().min(1).max(100).default(25),
            /** createdAt of the last item from the previous page (ISO). */
            before: z.coerce.date().optional(),
            stage: z.enum(CONVERSATION_STATES).optional(),
            /** Matches name, phone or email. */
            q: z.string().trim().min(1).max(100).optional(),
          }),
          response: { 200: z.object({ items: z.array(Lead), nextBefore: z.date().nullable() }) },
        },
      },
      async (req) => {
        const { limit, before, stage, q } = req.query;
        const t = req.tenant!;
        const rows = await deps.db.withTenant(t.orgId, (tx) =>
          tx
            .select(leadSelect)
            .from(schema.leads)
            .leftJoin(schema.leadSources, eq(schema.leadSources.id, schema.leads.sourceId))
            .where(
              and(
                eq(schema.leads.isSandbox, false),
                before ? lt(schema.leads.createdAt, before) : undefined,
                stage ? eq(schema.leads.stage, stage) : undefined,
                q ? leadMatches(q) : undefined,
              ),
            )
            .orderBy(desc(schema.leads.createdAt))
            .limit(limit + 1),
        );
        const page = rows.slice(0, limit).map(toLead);
        return { items: page, nextBefore: rows.length > limit ? page[page.length - 1]!.createdAt : null };
      },
    );

    app.get(
      "/v1/leads/:id",
      {
        preValidation: deps.requireTenant({ lead: ["read"] }),
        schema: {
          tags: ["leads"],
          summary: "One lead with its answers, conversations and appointments",
          params: z.object({ id: z.uuid() }),
          response: { 200: LeadDetail },
        },
      },
      async (req) => {
        return deps.db.withTenant(req.tenant!.orgId, async (tx) => {
          const [row] = await tx
            .select(leadSelect)
            .from(schema.leads)
            .leftJoin(schema.leadSources, eq(schema.leadSources.id, schema.leads.sourceId))
            .where(eq(schema.leads.id, req.params.id));
          if (!row) throw notFound("Lead");
          const conversations = await tx
            .select({
              id: schema.conversations.id,
              channel: schema.conversations.channel,
              state: schema.conversations.state,
              control: schema.conversations.control,
              updatedAt: schema.conversations.updatedAt,
            })
            .from(schema.conversations)
            .where(eq(schema.conversations.leadId, row.id))
            .orderBy(desc(schema.conversations.updatedAt));
          const appointments = await tx
            .select({
              id: schema.appointments.id,
              startsAt: schema.appointments.startsAt,
              endsAt: schema.appointments.endsAt,
              status: schema.appointments.status,
              meetingType: schema.bookingRules.meetingType,
            })
            .from(schema.appointments)
            .innerJoin(schema.bookingRules, eq(schema.bookingRules.id, schema.appointments.bookingRuleId))
            .where(eq(schema.appointments.leadId, row.id))
            .orderBy(desc(schema.appointments.startsAt));
          return { ...toLead(row), timezone: row.timezone, conversations, appointments };
        });
      },
    );

    app.get(
      "/v1/leads/:id/export",
      {
        preValidation: deps.requireTenant({ lead: ["export"] }),
        schema: {
          tags: ["leads"],
          summary: "Everything stored about one lead, as a JSON download (data subject access request)",
          params: z.object({ id: z.uuid() }),
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        const data = await deps.db.withTenant(t.orgId, async (tx) => {
          const [lead] = await tx.select().from(schema.leads).where(eq(schema.leads.id, req.params.id));
          if (!lead) throw notFound("Lead");
          const conversations = await tx
            .select()
            .from(schema.conversations)
            .where(eq(schema.conversations.leadId, lead.id))
            .orderBy(asc(schema.conversations.createdAt));
          const convIds = conversations.map((c) => c.id);
          const messages = convIds.length
            ? await tx
                .select({
                  conversationId: schema.messages.conversationId,
                  direction: schema.messages.direction,
                  channel: schema.messages.channel,
                  author: schema.messages.author,
                  subject: schema.messages.subject,
                  body: schema.messages.body,
                  status: schema.messages.status,
                  createdAt: schema.messages.createdAt,
                })
                .from(schema.messages)
                .where(inArray(schema.messages.conversationId, convIds))
                .orderBy(asc(schema.messages.createdAt))
            : [];
          const handoffs = convIds.length
            ? await tx
                .select({
                  conversationId: schema.handoffs.conversationId,
                  reason: schema.handoffs.reason,
                  detail: schema.handoffs.detail,
                  createdAt: schema.handoffs.createdAt,
                  resolvedAt: schema.handoffs.resolvedAt,
                })
                .from(schema.handoffs)
                .where(inArray(schema.handoffs.conversationId, convIds))
            : [];
          const appointments = await tx
            .select({
              startsAt: schema.appointments.startsAt,
              endsAt: schema.appointments.endsAt,
              status: schema.appointments.status,
              createdAt: schema.appointments.createdAt,
            })
            .from(schema.appointments)
            .where(eq(schema.appointments.leadId, lead.id));
          const consent = await tx
            .select({
              channel: schema.consentRecords.channel,
              action: schema.consentRecords.action,
              source: schema.consentRecords.source,
              evidence: schema.consentRecords.evidence,
              at: schema.consentRecords.at,
            })
            .from(schema.consentRecords)
            .where(eq(schema.consentRecords.leadId, lead.id));
          await tx.insert(schema.auditLog).values({
            organizationId: t.orgId,
            actorUserId: t.userId,
            action: "lead.exported",
            targetType: "lead",
            targetId: lead.id,
            ip: req.ip,
          });
          return {
            exportedAt: new Date(),
            lead: {
              id: lead.id,
              name: lead.name,
              phone: lead.phone,
              email: lead.email,
              timezone: lead.timezone,
              stage: lead.stage,
              answers: lead.fields,
              optedOutAt: lead.optedOutAt,
              crmContactId: lead.crmContactId,
              createdAt: lead.createdAt,
            },
            consent,
            conversations: conversations.map((c) => ({
              id: c.id,
              channel: c.channel,
              state: c.state,
              createdAt: c.createdAt,
              messages: messages
                .filter((m) => m.conversationId === c.id)
                .map(({ conversationId: _c, ...m }) => m),
              handoffs: handoffs
                .filter((h) => h.conversationId === c.id)
                .map(({ conversationId: _c, ...h }) => h),
            })),
            appointments,
            notStoredHere:
              "Copies may also exist in your connected CRM and calendar, and with your messaging provider.",
          };
        });
        return reply
          .header("content-disposition", `attachment; filename="lead-${req.params.id}.json"`)
          .header("cache-control", "no-store")
          .send(data);
      },
    );

    app.delete(
      "/v1/leads/:id",
      {
        preValidation: deps.requireTenant({ lead: ["erase"] }),
        schema: {
          tags: ["leads"],
          summary:
            "Erase a lead and everything about them (right to erasure). Does not reach the CRM, calendar or messaging provider.",
          params: z.object({ id: z.uuid() }),
          response: { 200: z.object({ erased: z.literal(true), removed: z.record(z.string(), z.number()) }) },
        },
      },
      async (req) => {
        const t = req.tenant!;
        const removed = await deps.db.withTenant(t.orgId, async (tx) => {
          const [lead] = await tx
            .select({ id: schema.leads.id, phone: schema.leads.phone, email: schema.leads.email })
            .from(schema.leads)
            .where(eq(schema.leads.id, req.params.id))
            .for("update");
          if (!lead) throw notFound("Lead");
          const convIds = (
            await tx
              .select({ id: schema.conversations.id })
              .from(schema.conversations)
              .where(eq(schema.conversations.leadId, lead.id))
          ).map((r) => r.id);
          const msgIds = convIds.length
            ? (
                await tx
                  .select({ id: schema.messages.id })
                  .from(schema.messages)
                  .where(inArray(schema.messages.conversationId, convIds))
              ).map((r) => r.id)
            : [];
          const apptIds = (
            await tx
              .select({ id: schema.appointments.id })
              .from(schema.appointments)
              .where(eq(schema.appointments.leadId, lead.id))
          ).map((r) => r.id);

          // Side effects still waiting must not go out after the erase, and their payloads hold ids
          // (and sometimes text) about the lead. Match any top-level payload value equal to an id of
          // the lead, its conversations, messages, appointments or handoffs.
          const handoffIds = convIds.length
            ? (
                await tx
                  .select({ id: schema.handoffs.id })
                  .from(schema.handoffs)
                  .where(inArray(schema.handoffs.conversationId, convIds))
              ).map((r) => r.id)
            : [];
          const ids = [lead.id, ...convIds, ...msgIds, ...apptIds, ...handoffIds];
          const outbox = await tx
            .delete(schema.outbox)
            .where(
              sql`exists (select 1 from jsonb_each_text(${schema.outbox.payload}) kv where kv.value in (${sql.join(
                ids.map((i) => sql`${i}`),
                sql`, `,
              )}))`,
            )
            .returning({ id: schema.outbox.id });

          // Raw webhooks and mock sends contain the phone number or email address verbatim.
          const contacts = [lead.phone, lead.email].filter((x): x is string => Boolean(x));
          const webhooks = contacts.length
            ? await tx
                .delete(schema.webhookEvents)
                .where(
                  or(...contacts.map((c) => sql`strpos(${schema.webhookEvents.payload}::text, ${c}) > 0`)),
                )
                .returning({ id: schema.webhookEvents.id })
            : [];
          const mockSends = contacts.length
            ? await tx
                .delete(schema.mockMessages)
                .where(inArray(schema.mockMessages.to, contacts))
                .returning({ id: schema.mockMessages.id })
            : [];

          // Conversations, messages, AI runs, tool calls, handoffs, consent records, appointments
          // and scheduled jobs go with the lead (ON DELETE CASCADE).
          await tx.delete(schema.leads).where(eq(schema.leads.id, lead.id));
          const counts = {
            conversations: convIds.length,
            messages: msgIds.length,
            appointments: apptIds.length,
            outbox: outbox.length,
            webhookEvents: webhooks.length,
            mockMessages: mockSends.length,
          };
          // The audit row names no personal data: only the id and what was removed.
          await tx.insert(schema.auditLog).values({
            organizationId: t.orgId,
            actorUserId: t.userId,
            action: "lead.erased",
            targetType: "lead",
            targetId: lead.id,
            diff: counts,
            ip: req.ip,
          });
          return counts;
        });
        return { erased: true as const, removed };
      },
    );
  };
