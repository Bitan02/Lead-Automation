import { and, eq, schema as s, sql, type Database, type TenantTx } from "@repo/db";
import { newId } from "@repo/shared";
import type { Producer } from "@repo/queue";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { TenantGuard } from "../plugins/tenant";

/** The signed-in user's test lead: one per user, so teammates can test at the same time. */
async function findSandbox(tx: TenantTx, userId: string) {
  const [row] = await tx
    .select({ leadId: s.leads.id, conversationId: s.conversations.id })
    .from(s.leads)
    .leftJoin(s.conversations, eq(s.conversations.leadId, s.leads.id))
    .where(and(eq(s.leads.isSandbox, true), sql`${s.leads.fields} ->> 'sandboxUserId' = ${userId}`))
    .limit(1);
  return row;
}

/**
 * The test chat (onboarding and settings). Messages go through the real agent with the tenant's
 * real settings, but nothing is sent to a phone or email, nothing is booked on the real calendar,
 * and the test lead is left out of the inbox, leads and analytics.
 */
export const sandboxRoutes =
  (deps: {
    db: Database;
    producer: Pick<Producer, "agent">;
    requireTenant: TenantGuard;
  }): FastifyPluginAsyncZod =>
  async (app) => {
    const guard = deps.requireTenant({ settings: ["read"], conversation: ["read"] });

    app.get(
      "/v1/sandbox",
      {
        preValidation: guard,
        schema: {
          tags: ["sandbox"],
          summary: "Your test conversation, if you started one (read it with GET /v1/conversations/:id)",
          response: { 200: z.object({ conversationId: z.uuid().nullable() }) },
        },
      },
      async (req) => {
        const t = req.tenant!;
        const row = await deps.db.withTenant(t.orgId, (tx) => findSandbox(tx, t.userId));
        return { conversationId: row?.conversationId ?? null };
      },
    );

    app.post(
      "/v1/sandbox/messages",
      {
        preValidation: guard,
        schema: {
          tags: ["sandbox"],
          summary: "Write to the AI as a test lead; the reply arrives on the conversation (live events)",
          body: z.object({ body: z.string().trim().min(1).max(1600) }).strict(),
          response: { 202: z.object({ conversationId: z.uuid() }) },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        const conversationId = await deps.db.withTenant(t.orgId, async (tx) => {
          let row = await findSandbox(tx, t.userId);
          if (!row) {
            const [lead] = await tx
              .insert(s.leads)
              .values({
                organizationId: t.orgId,
                name: "Test Lead",
                isSandbox: true,
                fields: { sandboxUserId: t.userId },
              })
              .returning({ id: s.leads.id });
            row = { leadId: lead!.id, conversationId: null };
          }
          if (!row.conversationId) {
            const [conv] = await tx
              .insert(s.conversations)
              .values({ organizationId: t.orgId, leadId: row.leadId, channel: "sms" })
              .returning({ id: s.conversations.id });
            row = { ...row, conversationId: conv!.id };
          }
          await tx.insert(s.messages).values({
            organizationId: t.orgId,
            conversationId: row.conversationId!,
            direction: "in",
            channel: "sms",
            author: "lead",
            body: req.body.body,
            providerId: `sandbox-${newId()}`,
            status: "received",
          });
          await tx
            .update(s.conversations)
            .set({ lastInboundAt: new Date() })
            .where(eq(s.conversations.id, row.conversationId!));
          return row.conversationId!;
        });
        // Short debounce: a quick second message joins the same turn, as with real leads.
        await deps.producer.agent(t.orgId, conversationId, "inbound", 1_000);
        return reply.status(202).send({ conversationId });
      },
    );

    app.delete(
      "/v1/sandbox",
      {
        preValidation: guard,
        schema: { tags: ["sandbox"], summary: "Start the test chat over", response: { 204: z.null() } },
      },
      async (req, reply) => {
        const t = req.tenant!;
        await deps.db.withTenant(t.orgId, async (tx) => {
          const row = await findSandbox(tx, t.userId);
          if (row) await tx.delete(s.leads).where(eq(s.leads.id, row.leadId));
        });
        return reply.status(204).send(null);
      },
    );
  };
