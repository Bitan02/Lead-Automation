import { CONVERSATION_STATES } from "@repo/shared";
import { and, desc, eq, lt, schema, type Database } from "@repo/db";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { TenantGuard } from "../plugins/tenant";

const Lead = z.object({
  id: z.uuid(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  stage: z.enum(CONVERSATION_STATES),
  sourceId: z.uuid().nullable(),
  createdAt: z.date(),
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
          }),
          response: { 200: z.object({ items: z.array(Lead), nextBefore: z.date().nullable() }) },
        },
      },
      async (req) => {
        const { limit, before, stage } = req.query;
        const t = req.tenant!;
        const rows = await deps.db.withTenant(t.orgId, (tx) =>
          tx
            .select({
              id: schema.leads.id,
              name: schema.leads.name,
              phone: schema.leads.phone,
              email: schema.leads.email,
              stage: schema.leads.stage,
              sourceId: schema.leads.sourceId,
              createdAt: schema.leads.createdAt,
            })
            .from(schema.leads)
            .where(
              and(
                before ? lt(schema.leads.createdAt, before) : undefined,
                stage ? eq(schema.leads.stage, stage) : undefined,
              ),
            )
            .orderBy(desc(schema.leads.createdAt))
            .limit(limit + 1),
        );
        const page = rows.slice(0, limit);
        return { items: page, nextBefore: rows.length > limit ? page[page.length - 1]!.createdAt : null };
      },
    );
  };
