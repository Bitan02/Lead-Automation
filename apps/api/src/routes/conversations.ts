import { CHANNELS, CONVERSATION_STATES, MESSAGE_STATUSES } from "@repo/shared";
import {
  and,
  desc,
  eq,
  lt,
  queueOutboundMessage,
  schema as s,
  sql,
  type Database,
  type TenantTx,
} from "@repo/db";
import type { Producer } from "@repo/queue";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpError, notFound } from "../plugins/errors";
import type { TenantContext, TenantGuard } from "../plugins/tenant";

const Conversation = z.object({
  id: z.uuid(),
  channel: z.enum(CHANNELS),
  state: z.enum(CONVERSATION_STATES),
  control: z.enum(["ai", "human"]),
  version: z.number().int(),
  lastInboundAt: z.date().nullable(),
  lastOutboundAt: z.date().nullable(),
  updatedAt: z.date(),
  lead: z.object({
    id: z.uuid(),
    name: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    optedOut: z.boolean(),
  }),
});

const Message = z.object({
  id: z.uuid(),
  direction: z.enum(["in", "out"]),
  channel: z.enum(CHANNELS),
  author: z.enum(["lead", "ai", "human", "system"]),
  body: z.string(),
  subject: z.string().nullable(),
  status: z.enum(MESSAGE_STATUSES),
  errorCode: z.string().nullable(),
  createdAt: z.date(),
});

const IdParams = z.object({ id: z.uuid() });

const conversationSelect = {
  id: s.conversations.id,
  channel: s.conversations.channel,
  state: s.conversations.state,
  control: s.conversations.control,
  version: s.conversations.version,
  lastInboundAt: s.conversations.lastInboundAt,
  lastOutboundAt: s.conversations.lastOutboundAt,
  updatedAt: s.conversations.updatedAt,
  leadId: s.leads.id,
  leadName: s.leads.name,
  leadPhone: s.leads.phone,
  leadEmail: s.leads.email,
  leadOptedOutAt: s.leads.optedOutAt,
};
type ConversationRow = {
  [K in keyof typeof conversationSelect]: (typeof conversationSelect)[K]["_"]["data"] | null;
};

const toConversation = (r: ConversationRow) => ({
  id: r.id!,
  channel: r.channel!,
  state: r.state!,
  control: r.control!,
  version: r.version!,
  lastInboundAt: r.lastInboundAt,
  lastOutboundAt: r.lastOutboundAt,
  updatedAt: r.updatedAt!,
  lead: {
    id: r.leadId!,
    name: r.leadName,
    phone: r.leadPhone,
    email: r.leadEmail,
    optedOut: r.leadOptedOutAt !== null,
  },
});

/** Locks the conversation row: staff actions and agent runs on one conversation never interleave. */
async function lockConversation(tx: TenantTx, id: string) {
  const [row] = await tx
    .select(conversationSelect)
    .from(s.conversations)
    .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
    .where(eq(s.conversations.id, id))
    .for("update", { of: s.conversations });
  if (!row) throw notFound("Conversation");
  return row;
}

async function audit(
  tx: TenantTx,
  t: TenantContext,
  ip: string,
  action: string,
  targetId: string,
  diff?: Record<string, unknown>,
) {
  await tx.insert(s.auditLog).values({
    organizationId: t.orgId,
    actorUserId: t.userId,
    action,
    targetType: "conversation",
    targetId,
    diff,
    ip,
  });
}

async function setControl(
  tx: TenantTx,
  id: string,
  control: "ai" | "human",
  state: (typeof CONVERSATION_STATES)[number] | null,
  stateBefore: (typeof CONVERSATION_STATES)[number] | null,
) {
  await tx
    .update(s.conversations)
    .set({
      control,
      ...(state ? { state } : {}),
      stateBeforeHandoff: stateBefore,
      version: sql`${s.conversations.version} + 1`,
    })
    .where(eq(s.conversations.id, id));
}

export const conversationRoutes =
  (deps: { db: Database; producer: Producer; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/conversations",
      {
        preHandler: deps.requireTenant({ conversation: ["read"] }),
        schema: {
          tags: ["conversations"],
          summary: "List conversations, most recently active first (cursor pagination)",
          querystring: z.object({
            limit: z.coerce.number().int().min(1).max(100).default(25),
            before: z.coerce.date().optional(),
            control: z.enum(["ai", "human"]).optional(),
          }),
          response: { 200: z.object({ items: z.array(Conversation), nextBefore: z.date().nullable() }) },
        },
      },
      async (req) => {
        const { limit, before, control } = req.query;
        const rows = await deps.db.withTenant(req.tenant!.orgId, (tx) =>
          tx
            .select(conversationSelect)
            .from(s.conversations)
            .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
            .where(
              and(
                before ? lt(s.conversations.updatedAt, before) : undefined,
                control ? eq(s.conversations.control, control) : undefined,
              ),
            )
            .orderBy(desc(s.conversations.updatedAt))
            .limit(limit + 1),
        );
        const page = rows.slice(0, limit).map(toConversation);
        return { items: page, nextBefore: rows.length > limit ? page[page.length - 1]!.updatedAt : null };
      },
    );

    app.get(
      "/v1/conversations/:id",
      {
        preHandler: deps.requireTenant({ conversation: ["read"] }),
        schema: {
          tags: ["conversations"],
          summary: "One conversation with its messages (oldest first)",
          params: IdParams,
          response: { 200: Conversation.extend({ messages: z.array(Message) }) },
        },
      },
      async (req) => {
        return deps.db.withTenant(req.tenant!.orgId, async (tx) => {
          const [row] = await tx
            .select(conversationSelect)
            .from(s.conversations)
            .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
            .where(eq(s.conversations.id, req.params.id));
          if (!row) throw notFound("Conversation");
          const messages = await tx
            .select({
              id: s.messages.id,
              direction: s.messages.direction,
              channel: s.messages.channel,
              author: s.messages.author,
              body: s.messages.body,
              subject: s.messages.subject,
              status: s.messages.status,
              errorCode: s.messages.errorCode,
              createdAt: s.messages.createdAt,
            })
            .from(s.messages)
            .where(eq(s.messages.conversationId, req.params.id))
            .orderBy(s.messages.createdAt, s.messages.id)
            .limit(500);
          return { ...toConversation(row), messages };
        });
      },
    );

    app.post(
      "/v1/conversations/:id/messages",
      {
        preHandler: deps.requireTenant({ conversation: ["reply"] }),
        schema: {
          tags: ["conversations"],
          summary: "Send a staff reply. Also takes the conversation over from the AI.",
          description:
            "Optional `Idempotency-Key` header: a retried request with the same key returns the first message instead of sending twice.",
          params: IdParams,
          headers: z.object({ "idempotency-key": z.string().min(1).max(200).optional() }).loose(),
          body: z
            .object({
              body: z.string().trim().min(1).max(1600),
              subject: z.string().trim().max(200).optional(),
            })
            .strict(),
          response: { 202: z.object({ messageId: z.uuid(), duplicate: z.boolean() }) },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        const key = req.headers["idempotency-key"];
        const result = await deps.db.withTenant(t.orgId, async (tx) => {
          const conv = await lockConversation(tx, req.params.id);
          if (conv.leadOptedOutAt)
            throw new HttpError(409, "opted_out", "This lead has opted out of messages");
          const r = await queueOutboundMessage(tx, {
            organizationId: t.orgId,
            conversationId: conv.id!,
            channel: conv.channel!,
            body: req.body.body,
            subject: req.body.subject,
            author: "human",
            authorUserId: t.userId,
            idempotencyKey: typeof key === "string" ? `staff:${t.userId}:${key}` : undefined,
          });
          if (r.duplicate) return r;
          // A human talking means the AI must stop, or the lead gets two voices.
          if (conv.control === "ai") {
            await setControl(tx, conv.id!, "human", "HANDOFF", conv.state);
            await audit(tx, t, req.ip, "conversation.takeover", conv.id!, { reason: "staff_reply" });
          }
          await audit(tx, t, req.ip, "conversation.replied", conv.id!, { messageId: r.messageId });
          return r;
        });
        return reply.status(202).send({ messageId: result.messageId, duplicate: result.duplicate });
      },
    );

    app.post(
      "/v1/conversations/:id/takeover",
      {
        preHandler: deps.requireTenant({ conversation: ["takeover"] }),
        schema: {
          tags: ["conversations"],
          summary: "Stop the AI; staff handles this conversation",
          params: IdParams,
          response: { 200: Conversation },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const conv = await lockConversation(tx, req.params.id);
          if (conv.control !== "human") {
            await setControl(tx, conv.id!, "human", "HANDOFF", conv.state);
            await tx.insert(s.handoffs).values({
              organizationId: t.orgId,
              conversationId: conv.id!,
              reason: "staff_takeover",
              assignedUserId: t.userId,
            });
            await audit(tx, t, req.ip, "conversation.takeover", conv.id!);
          }
          return toConversation(await lockConversation(tx, req.params.id));
        });
      },
    );

    app.post(
      "/v1/conversations/:id/release",
      {
        preHandler: deps.requireTenant({ conversation: ["takeover"] }),
        schema: {
          tags: ["conversations"],
          summary: "Hand the conversation back to the AI",
          params: IdParams,
          response: { 200: Conversation },
        },
      },
      async (req) => {
        const t = req.tenant!;
        let resume = false;
        const result = await deps.db.withTenant(t.orgId, async (tx) => {
          const conv = await lockConversation(tx, req.params.id);
          if (conv.control !== "ai") {
            const [h] = await tx
              .select({ stateBefore: s.conversations.stateBeforeHandoff })
              .from(s.conversations)
              .where(eq(s.conversations.id, conv.id!));
            const back = conv.leadOptedOutAt ? "OPTED_OUT" : (h?.stateBefore ?? "ENGAGED");
            await setControl(tx, conv.id!, "ai", back, null);
            await tx
              .update(s.handoffs)
              .set({ resolvedAt: new Date() })
              .where(and(eq(s.handoffs.conversationId, conv.id!), sql`${s.handoffs.resolvedAt} is null`));
            await audit(tx, t, req.ip, "conversation.release", conv.id!, { state: back });
            // Pick up anything the lead said while staff had it (and staff didn't answer).
            const [pending] = await tx
              .select({ id: s.messages.id })
              .from(s.messages)
              .where(
                and(
                  eq(s.messages.conversationId, conv.id!),
                  eq(s.messages.direction, "in"),
                  sql`${s.messages.processedAt} is null`,
                  sql`${s.messages.createdAt} > coalesce((select max(o.created_at) from messages o where o.conversation_id = ${conv.id!} and o.direction = 'out'), 'epoch')`,
                ),
              )
              .limit(1);
            resume = Boolean(pending) && !conv.leadOptedOutAt;
          }
          return toConversation(await lockConversation(tx, req.params.id));
        });
        if (resume) await deps.producer.agent(t.orgId, result.id, "inbound");
        return result;
      },
    );
  };
