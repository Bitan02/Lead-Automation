import { and, asc, eq, schema as s, type Database, type TenantTx } from "@repo/db";
import { randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpError, notFound } from "../plugins/errors";
import type { TenantContext, TenantGuard } from "../plugins/tenant";

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM (24-hour)");

const AgentSettings = z.object({
  businessName: z.string().trim().min(1).max(120),
  businessSummary: z.string().trim().max(2000),
  tone: z.string().trim().min(1).max(200),
  discloseAi: z.boolean(),
  hardRules: z.array(z.string().trim().min(1).max(300)).max(20),
  quietHours: z.object({ start: HHMM, end: HHMM, replyGraceMinutes: z.number().int().min(0).max(60) }),
  smsMaxChars: z.number().int().min(160).max(1600),
  handoffConfidenceThreshold: z.number().int().min(0).max(100),
  handoffNotifyEmails: z.array(z.email()).max(10),
});

const Question = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lowercase letters, digits and _ (e.g. budget_usd)"),
    prompt: z.string().trim().min(3).max(300),
    type: z.enum(["text", "number", "enum", "date", "boolean"]),
    options: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
    required: z.boolean(),
    disqualifyIf: z.object({ op: z.enum(["eq", "neq", "lt", "gt", "in"]), value: z.unknown() }).optional(),
  })
  .refine((q) => q.type !== "enum" || (q.options?.length ?? 0) >= 2, {
    message: "a choice question needs at least two options",
    path: ["options"],
  });

const Questions = z
  .array(Question)
  .max(12)
  .refine((qs) => new Set(qs.map((q) => q.key)).size === qs.length, "question keys must be unique");

const Interval = z
  .object({ start: HHMM, end: HHMM })
  .refine((i) => i.start < i.end, "end must be after start");
const BookingRule = z.object({
  meetingType: z.string().trim().min(1).max(120),
  durationMin: z.number().int().min(10).max(240),
  bufferBeforeMin: z.number().int().min(0).max(120),
  bufferAfterMin: z.number().int().min(0).max(120),
  /** Keys "0" (Sunday) to "6" (Saturday), in the organization's time zone. */
  workingHours: z.partialRecord(z.enum(["0", "1", "2", "3", "4", "5", "6"]), z.array(Interval).max(4)),
  minNoticeMin: z.number().int().min(0).max(10_080),
  maxDaysAhead: z.number().int().min(1).max(90),
});

const FollowUps = z.object({
  active: z.boolean(),
  steps: z
    .array(
      z.object({
        delayMinutes: z
          .number()
          .int()
          .min(30)
          .max(60 * 24 * 60),
        templateHint: z.string().trim().max(200),
      }),
    )
    .max(6),
});

const KbDoc = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20_000),
});

const KbDocOut = KbDoc.extend({ id: z.uuid(), updatedAt: z.date() });

const Settings = z.object({
  organization: z.object({
    name: z.string(),
    timezone: z.string(),
    monthlyLlmBudgetCents: z.number().int(),
    onboardedAt: z.date().nullable(),
  }),
  agent: AgentSettings.nullable(),
  questions: z.array(z.record(z.string(), z.unknown())),
  bookingRule: BookingRule.extend({ id: z.uuid() }).nullable(),
  followUps: FollowUps.extend({ sequenceId: z.uuid().nullable() }),
  knowledge: z.array(KbDocOut),
  channels: z.array(z.object({ channel: z.string(), address: z.string() })),
  leadSources: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      name: z.string(),
      publicKey: z.string(),
      active: z.boolean(),
    }),
  ),
});

/** Default nudges for a new tenant (the same as the seed's). */
export const DEFAULT_FOLLOW_UPS = [
  { delayMinutes: 60 * 24, templateHint: "gentle check-in" },
  { delayMinutes: 60 * 24 * 3, templateHint: "share one useful fact, ask one question" },
  { delayMinutes: 60 * 24 * 7, templateHint: "last message, leave the door open" },
];

/** Splits a document into chunks for full-text search, on paragraph boundaries where possible. */
export function chunk(body: string, max = 1000): string[] {
  const out: string[] = [];
  let cur = "";
  for (const para of body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)) {
    if (cur && cur.length + para.length + 2 > max) {
      out.push(cur);
      cur = "";
    }
    if (para.length > max) {
      for (let i = 0; i < para.length; i += max) out.push(para.slice(i, i + max));
      continue;
    }
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  if (cur) out.push(cur);
  return out;
}

async function audit(tx: TenantTx, t: TenantContext, ip: string, action: string, targetId: string) {
  await tx.insert(s.auditLog).values({
    organizationId: t.orgId,
    actorUserId: t.userId,
    action,
    targetType: "settings",
    targetId,
    ip,
  });
}

async function firstSequence(tx: TenantTx) {
  const [seq] = await tx
    .select()
    .from(s.followUpSequences)
    .orderBy(asc(s.followUpSequences.createdAt))
    .limit(1);
  return seq;
}

async function replaceFollowUps(tx: TenantTx, orgId: string, f: z.infer<typeof FollowUps>) {
  let seq = await firstSequence(tx);
  if (!seq)
    [seq] = await tx
      .insert(s.followUpSequences)
      .values({ organizationId: orgId, name: "Default nudges", active: f.active })
      .returning();
  else
    await tx.update(s.followUpSequences).set({ active: f.active }).where(eq(s.followUpSequences.id, seq.id));
  await tx.delete(s.followUpSteps).where(eq(s.followUpSteps.sequenceId, seq!.id));
  if (f.steps.length)
    await tx.insert(s.followUpSteps).values(
      f.steps.map((st, i) => ({
        organizationId: orgId,
        sequenceId: seq!.id,
        stepNo: i + 1,
        delayMinutes: st.delayMinutes,
        templateHint: st.templateHint,
      })),
    );
}

async function loadSettings(tx: TenantTx, orgId: string): Promise<z.infer<typeof Settings>> {
  const [org] = await tx.select().from(s.organizations).where(eq(s.organizations.id, orgId));
  if (!org) throw notFound("Organization");
  const [agent] = await tx.select().from(s.agentSettings).limit(1);
  const [q] = await tx
    .select()
    .from(s.qualificationConfigs)
    .where(eq(s.qualificationConfigs.active, true))
    .limit(1);
  const [rule] = await tx
    .select()
    .from(s.bookingRules)
    .where(eq(s.bookingRules.active, true))
    .orderBy(asc(s.bookingRules.createdAt))
    .limit(1);
  const seq = await firstSequence(tx);
  const steps = seq
    ? await tx
        .select()
        .from(s.followUpSteps)
        .where(eq(s.followUpSteps.sequenceId, seq.id))
        .orderBy(asc(s.followUpSteps.stepNo))
    : [];
  const knowledge = await tx
    .select({
      id: s.kbDocuments.id,
      title: s.kbDocuments.title,
      body: s.kbDocuments.body,
      updatedAt: s.kbDocuments.updatedAt,
    })
    .from(s.kbDocuments)
    .orderBy(asc(s.kbDocuments.createdAt));
  const channels = await tx
    .select({ channel: s.channelAddresses.channel, address: s.channelAddresses.address })
    .from(s.channelAddresses);
  const leadSources = await tx
    .select({
      id: s.leadSources.id,
      kind: s.leadSources.kind,
      name: s.leadSources.name,
      publicKey: s.leadSources.publicKey,
      active: s.leadSources.active,
    })
    .from(s.leadSources)
    .orderBy(asc(s.leadSources.createdAt));
  return {
    organization: {
      name: org.name,
      timezone: org.timezone,
      monthlyLlmBudgetCents: org.monthlyLlmBudgetCents,
      onboardedAt: org.onboardedAt,
    },
    agent: agent
      ? {
          businessName: agent.businessName,
          businessSummary: agent.businessSummary,
          tone: agent.tone,
          discloseAi: agent.discloseAi,
          hardRules: agent.hardRules,
          quietHours: agent.quietHours,
          smsMaxChars: agent.smsMaxChars,
          handoffConfidenceThreshold: agent.handoffConfidenceThreshold,
          handoffNotifyEmails: agent.handoffNotifyEmails,
        }
      : null,
    questions: (q?.questions ?? []) as unknown as Array<Record<string, unknown>>,
    bookingRule: rule
      ? {
          id: rule.id,
          meetingType: rule.meetingType,
          durationMin: rule.durationMin,
          bufferBeforeMin: rule.bufferBeforeMin,
          bufferAfterMin: rule.bufferAfterMin,
          workingHours: rule.workingHours as z.infer<typeof BookingRule>["workingHours"],
          minNoticeMin: rule.minNoticeMin,
          maxDaysAhead: rule.maxDaysAhead,
        }
      : null,
    followUps: {
      sequenceId: seq?.id ?? null,
      active: seq?.active ?? false,
      steps: steps.map((x) => ({ delayMinutes: x.delayMinutes, templateHint: x.templateHint })),
    },
    knowledge,
    channels,
    leadSources,
  };
}

/** Tenant configuration: what the agent says, asks, books and follows up with. */
export const settingsRoutes =
  (deps: { db: Database; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    const read = deps.requireTenant({ settings: ["read"] });
    const write = deps.requireTenant({ settings: ["write"] });

    app.get(
      "/v1/settings",
      {
        preValidation: read,
        schema: { tags: ["settings"], summary: "All tenant settings", response: { 200: Settings } },
      },
      async (req) => deps.db.withTenant(req.tenant!.orgId, (tx) => loadSettings(tx, req.tenant!.orgId)),
    );

    app.put(
      "/v1/settings/agent",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Business profile and AI behaviour",
          body: AgentSettings,
          response: { 200: AgentSettings },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          await tx
            .insert(s.agentSettings)
            .values({ organizationId: t.orgId, ...req.body })
            .onConflictDoUpdate({
              target: s.agentSettings.organizationId,
              set: { ...req.body, updatedAt: new Date() },
            });
          await audit(tx, t, req.ip, "settings.agent_updated", t.orgId);
          return req.body;
        });
      },
    );

    app.put(
      "/v1/settings/qualification",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Questions the AI asks to qualify a lead (in order)",
          body: z.object({ questions: Questions }),
          response: { 200: z.object({ questions: z.array(z.record(z.string(), z.unknown())) }) },
        },
      },
      async (req) => {
        const t = req.tenant!;
        const questions = req.body
          .questions as unknown as (typeof s.qualificationConfigs.$inferInsert)["questions"];
        return deps.db.withTenant(t.orgId, async (tx) => {
          const [cur] = await tx
            .select({ id: s.qualificationConfigs.id })
            .from(s.qualificationConfigs)
            .where(eq(s.qualificationConfigs.active, true))
            .limit(1);
          if (cur)
            await tx
              .update(s.qualificationConfigs)
              .set({ questions, updatedAt: new Date() })
              .where(eq(s.qualificationConfigs.id, cur.id));
          else await tx.insert(s.qualificationConfigs).values({ organizationId: t.orgId, questions });
          await audit(tx, t, req.ip, "settings.qualification_updated", t.orgId);
          return { questions: req.body.questions as Array<Record<string, unknown>> };
        });
      },
    );

    app.put(
      "/v1/settings/booking-rule",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Meeting type, length and bookable hours",
          body: BookingRule,
          response: { 200: BookingRule.extend({ id: z.uuid() }) },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const [cur] = await tx
            .select({ id: s.bookingRules.id })
            .from(s.bookingRules)
            .where(eq(s.bookingRules.active, true))
            .orderBy(asc(s.bookingRules.createdAt))
            .limit(1);
          const [row] = cur
            ? await tx
                .update(s.bookingRules)
                .set({ ...req.body, updatedAt: new Date() })
                .where(eq(s.bookingRules.id, cur.id))
                .returning({ id: s.bookingRules.id })
            : await tx
                .insert(s.bookingRules)
                .values({ organizationId: t.orgId, ...req.body })
                .returning({ id: s.bookingRules.id });
          await audit(tx, t, req.ip, "settings.booking_rule_updated", row!.id);
          return { id: row!.id, ...req.body };
        });
      },
    );

    app.put(
      "/v1/settings/follow-ups",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Follow-up nudges when a lead stops replying (replaces the steps)",
          body: FollowUps,
          response: { 200: FollowUps },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          await replaceFollowUps(tx, t.orgId, req.body);
          await audit(tx, t, req.ip, "settings.follow_ups_updated", t.orgId);
          return req.body;
        });
      },
    );

    app.post(
      "/v1/settings/knowledge",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Add a knowledge document (facts the AI may quote)",
          body: KbDoc,
          response: { 201: KbDocOut },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        const doc = await deps.db.withTenant(t.orgId, async (tx) => {
          const [d] = await tx
            .insert(s.kbDocuments)
            .values({ organizationId: t.orgId, ...req.body })
            .returning();
          await tx.insert(s.kbChunks).values(
            chunk(req.body.body).map((content) => ({
              organizationId: t.orgId,
              documentId: d!.id,
              content,
            })),
          );
          await audit(tx, t, req.ip, "settings.knowledge_added", d!.id);
          return d!;
        });
        return reply
          .status(201)
          .send({ id: doc.id, title: doc.title, body: doc.body, updatedAt: doc.updatedAt });
      },
    );

    app.put(
      "/v1/settings/knowledge/:id",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Replace a knowledge document",
          params: z.object({ id: z.uuid() }),
          body: KbDoc,
          response: { 200: KbDocOut },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const [d] = await tx
            .update(s.kbDocuments)
            .set({ ...req.body, updatedAt: new Date() })
            .where(eq(s.kbDocuments.id, req.params.id))
            .returning();
          if (!d) throw notFound("Knowledge document");
          await tx.delete(s.kbChunks).where(eq(s.kbChunks.documentId, d.id));
          await tx
            .insert(s.kbChunks)
            .values(
              chunk(req.body.body).map((content) => ({ organizationId: t.orgId, documentId: d.id, content })),
            );
          await audit(tx, t, req.ip, "settings.knowledge_updated", d.id);
          return { id: d.id, title: d.title, body: d.body, updatedAt: d.updatedAt };
        });
      },
    );

    app.delete(
      "/v1/settings/knowledge/:id",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary: "Delete a knowledge document",
          params: z.object({ id: z.uuid() }),
          response: { 204: z.null() },
        },
      },
      async (req, reply) => {
        const t = req.tenant!;
        await deps.db.withTenant(t.orgId, async (tx) => {
          const [d] = await tx
            .delete(s.kbDocuments)
            .where(eq(s.kbDocuments.id, req.params.id))
            .returning({ id: s.kbDocuments.id });
          if (!d) throw notFound("Knowledge document");
          await audit(tx, t, req.ip, "settings.knowledge_deleted", d.id);
        });
        return reply.status(204).send(null);
      },
    );

    app.post(
      "/v1/onboarding/complete",
      {
        preValidation: write,
        schema: {
          tags: ["settings"],
          summary:
            "Finish onboarding: needs a business profile, questions and booking hours. Adds a website form lead source and default follow-ups if missing.",
          response: { 200: Settings },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const cur = await loadSettings(tx, t.orgId);
          const missing = [
            !cur.agent && "business profile",
            cur.questions.length === 0 && "qualification questions",
            !cur.bookingRule && "booking hours",
          ].filter(Boolean);
          if (missing.length)
            throw new HttpError(422, "onboarding_incomplete", `Still needed: ${missing.join(", ")}`);
          if (!cur.followUps.sequenceId)
            await replaceFollowUps(tx, t.orgId, { active: true, steps: DEFAULT_FOLLOW_UPS });
          const [hasForm] = await tx
            .select({ id: s.leadSources.id })
            .from(s.leadSources)
            .where(and(eq(s.leadSources.kind, "form")))
            .limit(1);
          if (!hasForm)
            await tx.insert(s.leadSources).values({
              organizationId: t.orgId,
              kind: "form",
              name: "Website form",
              publicKey: `form_${randomBytes(9).toString("base64url")}`,
            });
          await tx
            .update(s.organizations)
            .set({ onboardedAt: cur.organization.onboardedAt ?? new Date() })
            .where(eq(s.organizations.id, t.orgId));
          await audit(tx, t, req.ip, "onboarding.completed", t.orgId);
          return loadSettings(tx, t.orgId);
        });
      },
    );
  };
