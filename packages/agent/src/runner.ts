import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  cancelFollowUps,
  dueFollowUp,
  FOLLOW_UP_STATES,
  markFollowUpUsed,
  queueCrmSync,
  scheduleNextFollowUp,
  queueOutboundMessage,
  schema as s,
  sql,
  type Database,
  type TenantTx,
  openHandoff,
  queueOutboxJob,
  type StaffNotification,
} from "@repo/db";
import { MockCalendar, type CalendarAdapter } from "@repo/integrations";
import type { AgentTrigger, Producer } from "@repo/queue";
import { FatalError, RetryableError, type ConversationState } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";
import { z } from "zod";
import {
  aiDisclosure,
  checkReply,
  HOLDING_REPLY,
  keepFirstQuestion,
  trimToLimit,
  type Issue,
} from "./guardrails/post";
import { looksLikeInjection, overBudget, quietHoursRelease } from "./guardrails/pre";
import type {
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
  LlmToolSpec,
  LlmUsage,
} from "./llm/types";
import {
  calendarKeyOf,
  loadCalendarIntegration,
  UnavailableCalendar,
  type CalendarResolver,
} from "./calendars";
import { buildSystemPrompt } from "./prompts/builder";
import { RESPOND_DESCRIPTION, RespondInput } from "./respond";
import { agentRuns, nextState, suggestionCause, toolsFor, type Cause, type ToolName } from "./state-machine";
import { TOOLS, type HandoffReason, type ToolContext } from "./tools";

/** Free/busy for test chats: an empty calendar shared by every tenant's sandbox. */
const SANDBOX_CALENDAR = new MockCalendar();

export interface AgentDeps {
  db: Database;
  llm: LlmProvider;
  /** Fixed calendar for every tenant (tests, simulator, evals). Otherwise `calendars` resolves one. */
  calendar?: CalendarAdapter;
  calendars?: CalendarResolver;
  logger: Logger;
  /** Enqueues a follow-up run when messages arrived during this one (worker only). */
  producer?: Pick<Producer, "agent">;
  now?: () => Date;
  /** Tool-loop iterations before the model must respond (ARCHITECTURE 6.1: 4). */
  maxToolIterations?: number;
}

export interface RunInput {
  orgId: string;
  conversationId: string;
  trigger: AgentTrigger;
  /** Sandbox/simulator: reply is stored as delivered, nothing goes to a provider, no quiet hours. */
  sandbox?: boolean;
  /** Last queue attempt: provider failures become a holding reply + handoff instead of a retry. */
  isLastAttempt?: boolean;
  traceId?: string;
}

export type Outcome = "replied" | "handoff" | "guardrail_blocked" | "error" | "skipped" | "opted_out";

export interface RunResult {
  outcome: Outcome;
  reason?: string;
  runId?: string;
  reply?: string;
  stateBefore?: ConversationState;
  stateAfter?: ConversationState;
  toolCalls?: Array<{ name: string; status: string }>;
  llmCalls?: number;
  usage?: LlmUsage;
  guardrails?: Array<Record<string, unknown>>;
}

/**
 * Model failures that retrying won't fix within the reply promise: a permanent error (bad key,
 * rejected request; the queue would dead-letter the job and the lead would hear nothing) or a
 * provider asking us to wait more than a minute (e.g. a daily quota). These get the holding reply
 * and a staff handoff now instead of a retry.
 */
function giveUpNow(err: unknown): boolean {
  if (err instanceof FatalError) return true;
  return err instanceof RetryableError && (err.retryAfterMs ?? 0) > 60_000;
}

const respondSpec = (): LlmToolSpec => ({
  name: "respond",
  description: RESPOND_DESCRIPTION,
  parameters: jsonSchema(RespondInput),
});

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return rest;
}

const TOOL_SPECS = Object.fromEntries(
  Object.values(TOOLS).map((t) => [
    t.name,
    { name: t.name, description: t.description, parameters: jsonSchema(t.input as z.ZodType) },
  ]),
) as Record<ToolName, LlmToolSpec>;

const addUsage = (a: LlmUsage, b: LlmUsage): LlmUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  costMicros: a.costMicros + b.costMicros,
});

/**
 * One agent turn (ARCHITECTURE 6.1). Everything happens in one tenant transaction holding a
 * per-conversation advisory lock, so two runs for one conversation never interleave (ADR-0006):
 * a second run finds the lock taken and is retried shortly. The reply goes out through the outbox,
 * so it exists only if the whole turn commits.
 */
export async function runAgentTurn(deps: AgentDeps, input: RunInput): Promise<RunResult> {
  const now = deps.now?.() ?? new Date();
  const result = await deps.db.withTenant(input.orgId, async (tx) => {
    const [{ locked }] = (await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${input.conversationId}, 42)) as locked`,
    )) as unknown as [{ locked: boolean }];
    if (!locked) throw new RetryableError("conversation busy", { retryAfterMs: 2_000 });
    return turn(deps, tx, input, now);
  });
  if (deps.producer && result.outcome !== "skipped" && result.outcome !== "opted_out" && result.snapshotAt) {
    // Messages that arrived while we were thinking get their own run (coalesced by the debounce).
    const [more] = await deps.db.withTenant(input.orgId, (tx) =>
      tx
        .select({ id: s.messages.id })
        .from(s.messages)
        .where(
          and(
            eq(s.messages.conversationId, input.conversationId),
            eq(s.messages.direction, "in"),
            isNull(s.messages.processedAt),
            gt(s.messages.createdAt, result.snapshotAt!),
          ),
        )
        .limit(1),
    );
    if (more) await deps.producer.agent(input.orgId, input.conversationId, "inbound");
  }
  const { snapshotAt: _s, ...rest } = result;
  return rest;
}

async function turn(
  deps: AgentDeps,
  tx: TenantTx,
  input: RunInput,
  now: Date,
): Promise<RunResult & { snapshotAt?: Date }> {
  const [conv] = await tx.select().from(s.conversations).where(eq(s.conversations.id, input.conversationId));
  if (!conv) return { outcome: "skipped", reason: "conversation not found" };
  const [lead] = await tx.select().from(s.leads).where(eq(s.leads.id, conv.leadId));
  const [settings] = await tx.select().from(s.agentSettings).limit(1);
  const [org] = await tx.select().from(s.organizations).where(eq(s.organizations.id, input.orgId));
  if (!lead || !settings || !org) return { outcome: "skipped", reason: "tenant not configured" };
  const [qconf] = await tx
    .select()
    .from(s.qualificationConfigs)
    .where(eq(s.qualificationConfigs.active, true))
    .limit(1);
  const questions = qconf?.questions ?? [];

  const unprocessed = await tx
    .select()
    .from(s.messages)
    .where(
      and(
        eq(s.messages.conversationId, conv.id),
        eq(s.messages.direction, "in"),
        isNull(s.messages.processedAt),
      ),
    )
    .orderBy(s.messages.createdAt, s.messages.id);
  const snapshotAt = now;
  const markProcessed = async (runId: string | null) => {
    if (unprocessed.length === 0) return;
    await tx
      .update(s.messages)
      .set({ processedAt: now, agentRunId: runId })
      .where(
        inArray(
          s.messages.id,
          unprocessed.map((m) => m.id),
        ),
      );
  };

  // ---- Pre-LLM guards (code only)
  if (lead.optedOutAt || conv.state === "OPTED_OUT") {
    await markProcessed(null);
    return { outcome: "opted_out", reason: "lead opted out" };
  }
  if (conv.control === "human") return { outcome: "skipped", reason: "staff has control" };
  if (!agentRuns(conv.state)) return { outcome: "skipped", reason: `agent does not run in ${conv.state}` };
  if (input.trigger === "inbound" && unprocessed.length === 0)
    return { outcome: "skipped", reason: "nothing new" };
  if (input.trigger === "new_lead") {
    const [prior] = await tx
      .select({ id: s.messages.id })
      .from(s.messages)
      .where(and(eq(s.messages.conversationId, conv.id), eq(s.messages.direction, "out")))
      .limit(1);
    if (prior) return { outcome: "skipped", reason: "already contacted" };
  }

  // Scheduled follow-up: only if it's still due and nobody wrote since.
  let followUp: Awaited<ReturnType<typeof dueFollowUp>> = null;
  if (input.trigger === "follow_up") {
    if (unprocessed.some((m) => m.author === "lead")) {
      input = { ...input, trigger: "inbound" }; // the lead wrote meanwhile: answer them instead
    } else {
      followUp = await dueFollowUp(tx, conv.id);
      if (!followUp) return { outcome: "skipped", reason: "no follow-up due" };
      if (!(FOLLOW_UP_STATES as readonly string[]).includes(conv.state))
        return { outcome: "skipped", reason: `no follow-ups in ${conv.state}` };
    }
  }

  // The dashboard's test chat runs in sandbox mode whatever triggered it.
  if (lead.isSandbox && !input.sandbox) input = { ...input, sandbox: true };

  const leadTz = lead.timezone ?? org.timezone;
  const lastInbound = unprocessed.at(-1)?.createdAt ?? conv.lastInboundAt;
  if (!input.sandbox) {
    const release = quietHoursRelease(now, leadTz, settings.quietHours, lastInbound);
    if (release) {
      await tx
        .insert(s.scheduledJobs)
        .values({
          organizationId: input.orgId,
          conversationId: conv.id,
          kind: "quiet_hours_release",
          payload: { trigger: input.trigger },
          runAt: release,
          dedupeKey: `quiet:${conv.id}:${release.toISOString()}`,
        })
        .onConflictDoNothing();
      return { outcome: "skipped", reason: `quiet hours until ${release.toISOString()}` };
    }
  }

  const period = now.toISOString().slice(0, 7);
  const [ledger] = await tx.select().from(s.usageLedger).where(eq(s.usageLedger.period, period)).limit(1);
  const stateBefore = conv.state;
  const leadMessages = unprocessed.filter((m) => m.author === "lead").map((m) => m.body);
  const injection = leadMessages.some(looksLikeInjection);

  // A lead reply moves an engaged or nurtured conversation into qualifying.
  let state: ConversationState = conv.state;
  const causes: Cause[] = [];
  if (input.trigger === "inbound" && leadMessages.length && (state === "ENGAGED" || state === "NURTURE")) {
    state = nextState(state, "lead_replied")!;
    causes.push("lead_replied");
  }

  const [run] = await tx
    .insert(s.agentRuns)
    .values({
      organizationId: input.orgId,
      conversationId: conv.id,
      trigger: input.trigger,
      provider: deps.llm.name,
      model: deps.llm.model,
      promptVersion: "pending",
      stateBefore,
      traceId: input.traceId,
    })
    .returning({ id: s.agentRuns.id });
  const runId = run!.id;
  const guardrails: Array<Record<string, unknown>> = [];
  if (injection) guardrails.push({ check: "injection_heuristic", result: "flagged" });

  const [rule] = await tx
    .select({ calendarIntegrationId: s.bookingRules.calendarIntegrationId })
    .from(s.bookingRules)
    .where(eq(s.bookingRules.active, true))
    .orderBy(s.bookingRules.createdAt)
    .limit(1);
  const calIntegration = await loadCalendarIntegration(tx, rule?.calendarIntegrationId);
  // Dashboard test leads book on a private calendar; evals and the simulator use the one they pass.
  const calendar = lead.isSandbox
    ? (deps.calendar ?? SANDBOX_CALENDAR)
    : (deps.calendar ??
      (calIntegration && deps.calendars
        ? deps.calendars(calIntegration)
        : new UnavailableCalendar("No calendar is connected; a team member will follow up to book.")));

  const ctx: ToolContext = {
    tx,
    orgId: input.orgId,
    now,
    businessTz: org.timezone,
    leadTz,
    conversation: conv,
    lead,
    settings,
    questions,
    calendar,
    // Test-chat bookings never hold a time on the real calendar.
    calendarKey: lead.isSandbox ? `sandbox:${input.orgId}` : calendarKeyOf(calIntegration, input.orgId),
    sandbox: input.sandbox,
    state,
    causes,
    facts: [settings.businessSummary, ...settings.hardRules],
  };

  if (overBudget(ledger?.llmCostMicros ?? 0, org.monthlyLlmBudgetCents)) {
    guardrails.push({ check: "budget", result: "exceeded" });
    ctx.handoff = { reason: "budget", detail: "Monthly AI budget reached" };
    return finish(deps, tx, input, now, {
      budgetCents: org.monthlyLlmBudgetCents,
      ctx,
      runId,
      stateBefore,
      unprocessed,
      markProcessed,
      reply: HOLDING_REPLY,
      outcome: "handoff",
      guardrails,
      usage: zeroUsage(),
      llmCalls: 0,
      toolLog: [],
      respond: undefined,
      promptVersion: "n/a",
      snapshotAt,
    });
  }

  // ---- Prompt and transcript
  const [appt] = await tx
    .select({ startsAt: s.appointments.startsAt })
    .from(s.appointments)
    .where(and(eq(s.appointments.leadId, lead.id), inArray(s.appointments.status, ["pending", "confirmed"])))
    .limit(1);
  const transcript = await tx
    .select({ direction: s.messages.direction, author: s.messages.author, body: s.messages.body })
    .from(s.messages)
    .where(eq(s.messages.conversationId, conv.id))
    .orderBy(desc(s.messages.createdAt), desc(s.messages.id))
    .limit(40);
  const messages: LlmMessage[] = toTranscript(transcript.reverse());
  const maxChars = conv.channel === "email" ? 2000 : settings.smsMaxChars;
  const build = () =>
    buildSystemPrompt({
      settings,
      questions,
      channel: conv.channel,
      maxChars,
      state: ctx.state,
      now,
      leadTz: ctx.leadTz,
      businessTz: org.timezone,
      lead: { name: ctx.lead.name, fields: ctx.lead.fields },
      offeredSlots: (ctx.conversation.offeredSlots ?? []).map((o) => ({ id: o.id, label: o.label })),
      trigger: input.trigger,
      followUp: followUp ? { stepNo: followUp.stepNo, hint: followUp.hint } : undefined,
      injectionFlagged: injection,
      upcomingAppointment: appt
        ? new Intl.DateTimeFormat("en-US", {
            timeZone: ctx.leadTz,
            dateStyle: "medium",
            timeStyle: "short",
          }).format(appt.startsAt)
        : undefined,
    });
  const promptVersion = build().version;

  const hints = (): LlmRequest["hints"] => ({
    state: ctx.state,
    trigger: input.trigger,
    followUpStep: followUp?.stepNo,
    businessName: settings.businessName,
    leadName: ctx.lead.name ?? undefined,
    leadMessages,
    fields: ctx.lead.fields,
    questions,
    offeredSlots: (ctx.conversation.offeredSlots ?? []).map((o) => ({ id: o.id, label: o.label })),
    hasAppointment: Boolean(appt),
  });

  // ---- Tool loop
  let usage = zeroUsage();
  let llmCalls = 0;
  const toolLog: Array<{
    seq: number;
    name: string;
    input: unknown;
    output: unknown;
    status: "ok" | "error" | "rejected";
    latencyMs: number;
  }> = [];
  let respond: RespondInput | undefined;
  let respondCall: LlmToolCall | undefined;
  let repairsLeft = 1;
  const maxIter = deps.maxToolIterations ?? 4;

  const call = async (onlyRespond: boolean): Promise<LlmResponse | "failed"> => {
    const tools = onlyRespond
      ? [respondSpec()]
      : [...toolsFor(ctx.state).map((n) => TOOL_SPECS[n]), respondSpec()];
    try {
      llmCalls++;
      const r = await deps.llm.complete({
        system: build().system,
        messages,
        tools,
        toolChoice: "required",
        hints: hints(),
      });
      usage = addUsage(usage, r.usage);
      return r;
    } catch (err) {
      if (input.isLastAttempt || giveUpNow(err)) {
        guardrails.push({ check: "llm_call", result: "failed", error: (err as Error).message });
        return "failed";
      }
      throw err;
    }
  };

  let llmFailed = false;
  for (let iter = 0; iter <= maxIter && !respond; iter++) {
    const r = await call(iter === maxIter);
    if (r === "failed") {
      llmFailed = true;
      break;
    }
    if (r.toolCalls.length === 0) {
      messages.push({ role: "assistant", content: r.text ?? "" });
      messages.push({ role: "user", content: "[system] Finish by calling the respond tool." });
      continue;
    }
    messages.push({ role: "assistant", content: r.text, toolCalls: r.toolCalls });
    for (const tc of r.toolCalls) {
      if (tc.name === "respond") {
        const parsed = RespondInput.safeParse(tc.args);
        if (parsed.success) {
          respond = parsed.data;
          respondCall = tc;
        } else if (repairsLeft-- > 0) {
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            name: "respond",
            content: JSON.stringify({ error: `invalid respond input: ${z.prettifyError(parsed.error)}` }),
          });
        } else {
          guardrails.push({ check: "respond_schema", result: "invalid_after_repair" });
          messages.push({ role: "tool", toolCallId: tc.id, name: "respond", content: '{"error":"invalid"}' });
        }
        continue;
      }
      const started = Date.now();
      const out = await runTool(ctx, tc, input.isLastAttempt ?? false);
      toolLog.push({
        seq: toolLog.length + 1,
        name: tc.name,
        input: tc.args,
        output: out.result,
        status: out.status,
        latencyMs: Date.now() - started,
      });
      messages.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify(out.result) });
    }
    if (!respond && guardrails.some((g) => g.check === "respond_schema")) break;
  }

  // ---- Post-LLM guards
  let reply: string;
  let outcome: Outcome = "replied";
  if (!respond) {
    guardrails.push({ check: "respond", result: llmFailed ? "llm_failed" : "missing" });
    ctx.handoff ??= {
      reason: "error",
      detail: llmFailed ? "LLM provider failed" : "Model did not produce a valid reply",
    };
    reply = HOLDING_REPLY;
    outcome = "handoff";
  } else {
    reply = respond.reply.trim();
    const leadText = leadMessages.join("\n");
    const check = (text: string) =>
      checkReply({
        reply: text,
        channel: conv.channel,
        maxChars,
        facts: ctx.facts,
        leadText,
        offeredLabels: (ctx.conversation.offeredSlots ?? []).map((o) => o.label),
      });
    let issues = check(reply);
    if (issues.length) {
      guardrails.push({ check: "post", result: "repair", issues });
      messages.push({
        role: "tool",
        toolCallId: respondCall!.id,
        name: "respond",
        content: JSON.stringify({ rejected: true, issues }),
      });
      messages.push({
        role: "user",
        content: `[guardrail] Your reply was not sent: ${describe(issues)}. Call respond again with a corrected reply.`,
      });
      const r = await call(true);
      const again = r === "failed" ? undefined : r.toolCalls.find((t) => t.name === "respond");
      const parsed = again ? RespondInput.safeParse(again.args) : undefined;
      if (parsed?.success) {
        respond = { ...parsed.data, handoff_reason: parsed.data.handoff_reason ?? respond.handoff_reason };
        reply = parsed.data.reply.trim();
        issues = check(reply);
      }
      if (issues.length) {
        guardrails.push({ check: "post", result: "after_repair", issues });
        if (
          issues.some(
            (i) => i.code === "unsupported_number" || i.code === "unknown_time" || i.code === "empty",
          )
        ) {
          ctx.handoff ??= {
            reason: "unanswerable",
            detail: `Reply blocked by guardrails: ${describe(issues)}`,
          };
          reply = HOLDING_REPLY;
          outcome = "guardrail_blocked";
        } else {
          if (issues.some((i) => i.code === "multiple_questions")) reply = keepFirstQuestion(reply);
          if (conv.channel !== "email") reply = trimToLimit(reply, maxChars);
        }
      }
    }
    // A handoff the model asked for keeps its reason and its reply; low confidence alone gets the
    // holding reply.
    if (respond.handoff_reason && !ctx.handoff)
      ctx.handoff = { reason: respond.handoff_reason as HandoffReason };
    const threshold = settings.handoffConfidenceThreshold / 100;
    if (respond.confidence < threshold && !ctx.handoff) {
      guardrails.push({ check: "confidence", result: "low", value: respond.confidence });
      ctx.handoff = { reason: "low_confidence", detail: `confidence ${respond.confidence}` };
      reply = HOLDING_REPLY;
    }
    if (respond.injection_suspected) guardrails.push({ check: "injection_model", result: "flagged" });
    if (ctx.handoff && outcome === "replied") outcome = "handoff";
  }

  return finish(deps, tx, input, now, {
    followUp: followUp ? { stepNo: followUp.stepNo, jobId: followUp.jobId } : undefined,
    budgetCents: org.monthlyLlmBudgetCents,
    ctx,
    runId,
    stateBefore,
    unprocessed,
    markProcessed,
    reply,
    outcome,
    guardrails,
    usage,
    llmCalls,
    toolLog,
    respond,
    promptVersion,
    snapshotAt,
  });
}

function describe(issues: Issue[]) {
  return issues.map((i) => `${i.code} (${i.detail})`).join("; ");
}

const zeroUsage = (): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costMicros: 0 });

async function runTool(
  ctx: ToolContext,
  tc: LlmToolCall,
  lastAttempt: boolean,
): Promise<{ result: Record<string, unknown>; status: "ok" | "error" | "rejected" }> {
  const name = tc.name as ToolName;
  const def = TOOLS[name];
  if (!def) return { result: { error: `unknown tool ${tc.name}` }, status: "rejected" };
  if (!toolsFor(ctx.state).includes(name))
    return { result: { error: `${tc.name} is not available at stage ${ctx.state}` }, status: "rejected" };
  const parsed = (def.input as z.ZodType).safeParse(tc.args ?? {});
  if (!parsed.success)
    return { result: { error: `invalid input: ${z.prettifyError(parsed.error)}` }, status: "rejected" };
  try {
    const result = await def.run(ctx, parsed.data as never);
    return { result, status: "error" in result ? "error" : "ok" };
  } catch (err) {
    // A failing tool must not abort the turn: the model gets the error and can apologize or hand off.
    // (Database errors still abort the transaction and surface here as a retry.)
    if ((err as { code?: string }).code || /Failed query/.test((err as Error).message)) throw err;
    // A transient provider failure (calendar rate limit, 503) retries the whole turn, which is
    // safe because the turn is one transaction; on the last attempt the model hears about it instead.
    if (err instanceof RetryableError && !lastAttempt) throw err;
    return { result: { error: `tool failed: ${(err as Error).message}` }, status: "error" };
  }
}

function toTranscript(rows: Array<{ direction: "in" | "out"; author: string; body: string }>): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const r of rows) {
    const role = r.direction === "in" ? "user" : "assistant";
    const text =
      r.direction === "in" && r.author === "system"
        ? `[${r.body}]`
        : r.author === "human"
          ? `[staff] ${r.body}`
          : r.body;
    const last = out.at(-1);
    if (last && last.role === role && role === "user") (last as { content: string }).content += `\n${text}`;
    else if (last && last.role === role && role === "assistant")
      (last as { content?: string }).content = `${(last as { content?: string }).content ?? ""}\n${text}`;
    else out.push(role === "user" ? { role, content: text } : { role, content: text });
  }
  if (out.length === 0 || out.at(-1)!.role !== "user")
    out.push({ role: "user", content: "[No new message from the lead. Write the next message.]" });
  return out;
}

interface FinishArgs {
  ctx: ToolContext;
  /** The tenant's monthly AI budget (for the 80% alert). */
  budgetCents: number;
  /** Set when this turn was a scheduled follow-up. */
  followUp?: { stepNo: number; jobId: string };
  runId: string;
  stateBefore: ConversationState;
  unprocessed: Array<{ id: string }>;
  markProcessed: (runId: string | null) => Promise<void>;
  reply: string;
  outcome: Outcome;
  guardrails: Array<Record<string, unknown>>;
  usage: LlmUsage;
  llmCalls: number;
  toolLog: Array<{
    seq: number;
    name: string;
    input: unknown;
    output: unknown;
    status: "ok" | "error" | "rejected";
    latencyMs: number;
  }>;
  respond: RespondInput | undefined;
  promptVersion: string;
  snapshotAt: Date;
}

async function finish(
  deps: AgentDeps,
  tx: TenantTx,
  input: RunInput,
  now: Date,
  a: FinishArgs,
): Promise<RunResult & { snapshotAt?: Date }> {
  const { ctx } = a;
  const conv = ctx.conversation;
  const started = now.getTime();

  // Staff may have taken over while we were thinking: their call wins, nothing is sent.
  const [fresh] = await tx
    .select({ control: s.conversations.control })
    .from(s.conversations)
    .where(eq(s.conversations.id, conv.id))
    .for("update");
  let outcome = a.outcome;
  let reply: string | undefined = a.reply;
  if (fresh?.control !== "ai") {
    outcome = "skipped";
    reply = undefined;
    a.guardrails.push({ check: "control", result: "staff took over during the run" });
  }

  let state = ctx.state;
  if (reply) {
    if (ctx.settings.discloseAi) {
      const [priorAi] = await tx
        .select({ id: s.messages.id })
        .from(s.messages)
        .where(
          and(
            eq(s.messages.conversationId, conv.id),
            eq(s.messages.direction, "out"),
            eq(s.messages.author, "ai"),
          ),
        )
        .limit(1);
      if (!priorAi) {
        const prefix = aiDisclosure(ctx.settings.businessName);
        const max = conv.channel === "email" ? 4000 : ctx.settings.smsMaxChars;
        reply = prefix + trimToLimit(reply, max - prefix.length);
      }
    }
    if (input.sandbox) {
      await tx.insert(s.messages).values({
        organizationId: input.orgId,
        conversationId: conv.id,
        direction: "out",
        channel: conv.channel,
        author: "ai",
        body: reply,
        status: "delivered",
      });
    } else {
      await queueOutboundMessage(tx, {
        organizationId: input.orgId,
        conversationId: conv.id,
        channel: conv.channel,
        body: reply,
        author: "ai",
        idempotencyKey: `run:${a.runId}:0`,
      });
    }
    if (state === "NEW") {
      state = nextState(state, "first_outbound") ?? state;
      ctx.causes.push("first_outbound");
    }
    const sugg = suggestionCause(state, a.respond?.next_state_suggestion);
    if (sugg && !ctx.handoff) {
      state = nextState(state, sugg)!;
      ctx.causes.push(sugg);
    } else if (a.respond?.next_state_suggestion && a.respond.next_state_suggestion !== state) {
      a.guardrails.push({
        check: "next_state_suggestion",
        result: "ignored",
        suggested: a.respond.next_state_suggestion,
      });
    }
  }

  const handoff = outcome !== "skipped" ? ctx.handoff : undefined;
  if (handoff) {
    await openHandoff(tx, {
      organizationId: input.orgId,
      conversationId: conv.id,
      reason: handoff.reason,
      detail: handoff.detail,
      sandbox: input.sandbox,
    });
    ctx.causes.push("handoff");
  }

  if (outcome !== "skipped") {
    await tx
      .update(s.conversations)
      .set({
        state: handoff ? "HANDOFF" : state,
        ...(handoff ? { stateBeforeHandoff: state, control: "human" as const } : {}),
        version: sql`${s.conversations.version} + 1`,
      })
      .where(eq(s.conversations.id, conv.id));
    await tx
      .update(s.leads)
      .set({ stage: handoff ? "HANDOFF" : state })
      .where(eq(s.leads.id, ctx.lead.id));
    const stageAfter = handoff ? "HANDOFF" : state;
    if (stageAfter !== ctx.lead.stage && !input.sandbox)
      await queueCrmSync(tx, {
        organizationId: input.orgId,
        leadId: ctx.lead.id,
        key: `lead:${ctx.lead.id}:${stageAfter}`,
      });
    await a.markProcessed(a.runId);
    if (a.followUp) await markFollowUpUsed(tx, a.followUp.jobId, a.runId);
    // Follow-ups: after an AI message in an active stage the next nudge is scheduled; anything
    // else (handoff, booked, disqualified, nothing sent) clears pending ones.
    if (
      outcome === "replied" &&
      reply &&
      !input.sandbox &&
      !handoff &&
      (FOLLOW_UP_STATES as readonly string[]).includes(state)
    ) {
      await scheduleNextFollowUp(
        tx,
        {
          organizationId: input.orgId,
          conversationId: conv.id,
          afterStep: a.followUp?.stepNo ?? 0,
          key: a.runId,
        },
        now,
      );
    } else {
      await cancelFollowUps(tx, conv.id);
    }
  }

  await tx
    .update(s.agentRuns)
    .set({
      promptVersion: a.promptVersion,
      stateAfter: outcome === "skipped" ? a.stateBefore : handoff ? "HANDOFF" : state,
      inputTokens: a.usage.inputTokens,
      outputTokens: a.usage.outputTokens,
      cachedInputTokens: a.usage.cachedInputTokens,
      costMicros: a.usage.costMicros,
      latencyMs: Date.now() - started,
      confidence: a.respond?.confidence,
      outcome,
      output: a.respond ? { ...a.respond, sent: reply ?? null } : { sent: reply ?? null },
      guardrailResults: a.guardrails,
      finishedAt: new Date(),
    })
    .where(eq(s.agentRuns.id, a.runId));
  if (a.toolLog.length) {
    await tx.insert(s.toolCalls).values(
      a.toolLog.map((t) => ({
        organizationId: input.orgId,
        agentRunId: a.runId,
        seq: t.seq,
        name: t.name,
        input: (t.input ?? {}) as object,
        output: t.output as object,
        status: t.status,
        latencyMs: t.latencyMs,
      })),
    );
  }
  const period = now.toISOString().slice(0, 7);
  const [spent] = await tx
    .insert(s.usageLedger)
    .values({ organizationId: input.orgId, period, llmCostMicros: a.usage.costMicros, llmRuns: 1 })
    .onConflictDoUpdate({
      target: [s.usageLedger.organizationId, s.usageLedger.period],
      set: {
        llmCostMicros: sql`${s.usageLedger.llmCostMicros} + ${a.usage.costMicros}`,
        llmRuns: sql`${s.usageLedger.llmRuns} + 1`,
      },
    })
    .returning({ spent: s.usageLedger.llmCostMicros });
  // Tell the owner once per month when 80% of the AI budget is used (at 100% the agent hands off).
  const budgetMicros = a.budgetCents * 10_000;
  if (
    budgetMicros > 0 &&
    spent &&
    spent.spent >= budgetMicros * 0.8 &&
    spent.spent - a.usage.costMicros < budgetMicros * 0.8
  ) {
    const payload: StaffNotification = { event: "budget", percent: 80, period };
    await queueOutboxJob(tx, {
      organizationId: input.orgId,
      kind: "notify_staff",
      payload,
      idempotencyKey: `notify:budget80:${input.orgId}:${period}`,
    });
  }

  deps.logger.info(
    {
      runId: a.runId,
      conversationId: conv.id,
      outcome,
      stateBefore: a.stateBefore,
      stateAfter: handoff ? "HANDOFF" : state,
      tools: a.toolLog.map((t) => t.name),
      llmCalls: a.llmCalls,
      costMicros: a.usage.costMicros,
    },
    "agent turn",
  );
  return {
    outcome,
    runId: a.runId,
    reply,
    stateBefore: a.stateBefore,
    stateAfter: outcome === "skipped" ? a.stateBefore : handoff ? "HANDOFF" : state,
    toolCalls: a.toolLog.map((t) => ({ name: t.name, status: t.status })),
    llmCalls: a.llmCalls,
    usage: a.usage,
    guardrails: a.guardrails,
    reason: handoff?.reason,
    snapshotAt: a.snapshotAt,
  };
}
