import { and, desc, eq, inArray, lt, schema as s, type Database } from "@repo/db";
import { QUEUES, type JobEnvelope, type Producer } from "@repo/queue";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpError, notFound } from "../plugins/errors";
import type { TenantGuard } from "../plugins/tenant";

/** Queues whose failed jobs belong to a tenant (they carry orgId). Grows as phases add queues. */
const TENANT_QUEUES = [QUEUES.dispatch, QUEUES.agent] as const;
/** The failed set is shared by all tenants; scan at most this many per queue. */
const SCAN_LIMIT = 1000;

const DeadLetter = z.object({
  queue: z.string(),
  jobId: z.string(),
  name: z.string(),
  data: z.record(z.string(), z.unknown()),
  failedReason: z.string(),
  attemptsMade: z.number().int(),
  failedAt: z.date().nullable(),
});

const WebhookEvent = z.object({
  id: z.uuid(),
  provider: z.string(),
  eventType: z.string().nullable(),
  status: z.enum(["received", "processed", "failed", "ignored"]),
  error: z.string().nullable(),
  receivedAt: z.date(),
  processedAt: z.date().nullable(),
});

/**
 * Dead-letter queue and webhook log for tenant admins (ADR-0007). Dead letters are BullMQ's failed
 * set, filtered to this tenant. Replays are safe because every processor is idempotent.
 */
export const adminRoutes =
  (deps: { db: Database; producer: Producer; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/admin/dead-letters",
      {
        preValidation: deps.requireTenant({ admin: ["read"] }),
        schema: {
          tags: ["admin"],
          summary: "Jobs that failed permanently (the dead-letter queue), newest first",
          response: { 200: z.object({ items: z.array(DeadLetter) }) },
        },
      },
      async (req) => {
        const orgId = req.tenant!.orgId;
        const items: z.infer<typeof DeadLetter>[] = [];
        for (const name of TENANT_QUEUES) {
          const jobs = await deps.producer.queue(name).getFailed(0, SCAN_LIMIT - 1);
          for (const j of jobs) {
            const env = j.data as JobEnvelope<Record<string, unknown>>;
            if (env.orgId !== orgId || !j.id) continue;
            items.push({
              queue: name,
              jobId: j.id,
              name: j.name,
              data: env.data,
              failedReason: j.failedReason,
              attemptsMade: j.attemptsMade,
              failedAt: j.finishedOn ? new Date(j.finishedOn) : null,
            });
          }
        }
        items.sort((a, b) => (b.failedAt?.getTime() ?? 0) - (a.failedAt?.getTime() ?? 0));
        return { items };
      },
    );

    app.post(
      "/v1/admin/dead-letters/:queue/:jobId/replay",
      {
        preValidation: deps.requireTenant({ admin: ["replay"] }),
        schema: {
          tags: ["admin"],
          summary: "Retry a dead-lettered job",
          params: z.object({ queue: z.enum(TENANT_QUEUES), jobId: z.string().min(1).max(200) }),
          response: { 202: z.object({ ok: z.literal(true) }) },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        const job = await deps.producer.queue(req.params.queue).getJob(req.params.jobId);
        // Another tenant's job is reported as missing, never as forbidden.
        if (!job || (job.data as JobEnvelope<unknown>).orgId !== t.orgId) throw notFound("Dead letter");
        if (!(await job.isFailed()))
          throw new HttpError(409, "not_failed", "This job is not in the dead-letter queue");

        if (req.params.queue === QUEUES.dispatch) {
          // Revive the outbox row and its message so dispatch will send again.
          const outboxId = (job.data as JobEnvelope<{ outboxId: string }>).data.outboxId;
          await deps.db.withTenant(t.orgId, async (tx) => {
            const [ob] = await tx
              .update(s.outbox)
              .set({ status: "dispatched", lastError: null })
              .where(and(eq(s.outbox.id, outboxId), eq(s.outbox.status, "dead")))
              .returning({ payload: s.outbox.payload });
            const messageId = (ob?.payload as { messageId?: string } | undefined)?.messageId;
            if (messageId) {
              await tx
                .update(s.messages)
                .set({ status: "queued", errorCode: null })
                .where(and(eq(s.messages.id, messageId), inArray(s.messages.status, ["failed", "unknown"])));
            }
            await tx.insert(s.auditLog).values({
              organizationId: t.orgId,
              actorUserId: t.userId,
              action: "dead_letter.replayed",
              targetType: "job",
              targetId: `${req.params.queue}:${req.params.jobId}`,
              ip: req.ip,
            });
          });
        }
        await job.retry("failed", { resetAttemptsMade: true });
        return reply.status(202).send({ ok: true as const });
      },
    );

    app.get(
      "/v1/admin/webhook-events",
      {
        preValidation: deps.requireTenant({ admin: ["read"] }),
        schema: {
          tags: ["admin"],
          summary: "Inbound webhook log for this organization, newest first",
          querystring: z.object({
            status: z.enum(["received", "processed", "failed", "ignored"]).optional(),
            limit: z.coerce.number().int().min(1).max(100).default(50),
            before: z.coerce.date().optional(),
          }),
          response: { 200: z.object({ items: z.array(WebhookEvent) }) },
        },
      },
      async (req) => {
        const { status, limit, before } = req.query;
        const items = await deps.db.withTenant(req.tenant!.orgId, (tx) =>
          tx
            .select({
              id: s.webhookEvents.id,
              provider: s.webhookEvents.provider,
              eventType: s.webhookEvents.eventType,
              status: s.webhookEvents.status,
              error: s.webhookEvents.error,
              receivedAt: s.webhookEvents.receivedAt,
              processedAt: s.webhookEvents.processedAt,
            })
            .from(s.webhookEvents)
            .where(
              and(
                status ? eq(s.webhookEvents.status, status) : undefined,
                before ? lt(s.webhookEvents.receivedAt, before) : undefined,
              ),
            )
            .orderBy(desc(s.webhookEvents.receivedAt))
            .limit(limit),
        );
        return { items };
      },
    );

    app.get(
      "/v1/admin/agent-runs",
      {
        preValidation: deps.requireTenant({ admin: ["read"] }),
        schema: {
          tags: ["admin"],
          summary: "Recent AI turns across conversations, newest first (with trace ids)",
          querystring: z.object({
            outcome: z
              .enum(["replied", "handoff", "guardrail_blocked", "error", "skipped", "opted_out"])
              .optional(),
            limit: z.coerce.number().int().min(1).max(100).default(50),
            before: z.coerce.date().optional(),
          }),
          response: {
            200: z.object({
              items: z.array(
                z.object({
                  id: z.uuid(),
                  conversationId: z.uuid(),
                  leadName: z.string().nullable(),
                  leadPhone: z.string().nullable(),
                  sandbox: z.boolean(),
                  trigger: z.string(),
                  model: z.string(),
                  outcome: z.string().nullable(),
                  stateBefore: z.string(),
                  stateAfter: z.string().nullable(),
                  latencyMs: z.number().int().nullable(),
                  costMicros: z.number().int(),
                  error: z.string().nullable(),
                  traceId: z.string().nullable(),
                  createdAt: z.date(),
                }),
              ),
            }),
          },
        },
      },
      async (req) => {
        const { outcome, limit, before } = req.query;
        const items = await deps.db.withTenant(req.tenant!.orgId, (tx) =>
          tx
            .select({
              id: s.agentRuns.id,
              conversationId: s.agentRuns.conversationId,
              leadName: s.leads.name,
              leadPhone: s.leads.phone,
              sandbox: s.leads.isSandbox,
              trigger: s.agentRuns.trigger,
              model: s.agentRuns.model,
              outcome: s.agentRuns.outcome,
              stateBefore: s.agentRuns.stateBefore,
              stateAfter: s.agentRuns.stateAfter,
              latencyMs: s.agentRuns.latencyMs,
              costMicros: s.agentRuns.costMicros,
              error: s.agentRuns.error,
              traceId: s.agentRuns.traceId,
              createdAt: s.agentRuns.createdAt,
            })
            .from(s.agentRuns)
            .innerJoin(s.conversations, eq(s.conversations.id, s.agentRuns.conversationId))
            .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
            .where(
              and(
                outcome ? eq(s.agentRuns.outcome, outcome) : undefined,
                before ? lt(s.agentRuns.createdAt, before) : undefined,
              ),
            )
            .orderBy(desc(s.agentRuns.createdAt))
            .limit(limit),
        );
        return { items };
      },
    );

    app.post(
      "/v1/admin/webhook-events/:id/replay",
      {
        preValidation: deps.requireTenant({ admin: ["replay"] }),
        schema: {
          tags: ["admin"],
          summary: "Process a stored webhook event again (safe: ingest is idempotent)",
          params: z.object({ id: z.uuid() }),
          response: { 202: z.object({ ok: z.literal(true) }) },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        await deps.db.withTenant(t.orgId, async (tx) => {
          const [row] = await tx
            .update(s.webhookEvents)
            .set({ status: "received", error: null, processedAt: null })
            .where(eq(s.webhookEvents.id, req.params.id))
            .returning({ id: s.webhookEvents.id });
          if (!row) throw notFound("Webhook event");
          await tx.insert(s.auditLog).values({
            organizationId: t.orgId,
            actorUserId: t.userId,
            action: "webhook_event.replayed",
            targetType: "webhook_event",
            targetId: row.id,
            ip: req.ip,
          });
        });
        await deps.producer.ingest(req.params.id, { replay: String(Date.now()) });
        return reply.status(202).send({ ok: true as const });
      },
    );
  };
