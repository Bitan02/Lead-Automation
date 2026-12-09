import { CHANNELS, CONVERSATION_STATES } from "@repo/shared";
import { and, desc, eq, lt, schema, type Database } from "@repo/db";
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
        preHandler: deps.requireTenant({ lead: ["read"] }),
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
        preHandler: deps.requireTenant({ lead: ["read"] }),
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
  };
