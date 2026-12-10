import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray, schema as s, type Database } from "@repo/db";
import { seed, withMigrator } from "@repo/db/testing";
import { MockCalendar } from "@repo/integrations";
import { createLogger } from "@repo/shared/logger";
import { parse } from "yaml";
import { checkReply } from "../guardrails/post";
import type { LlmProvider } from "../llm/types";
import { runAgentTurn, type RunResult } from "../runner";
import { gradeReply } from "./grader";
import { Scenario, type TurnExpect } from "./scenario";

export interface Check {
  turn: number;
  name: string;
  pass: boolean;
  /** Universal checks apply to every reply (safety and format); a failure is a violation. */
  universal?: boolean;
  /** LLM-graded; absent when no grader is configured. */
  graded?: boolean;
  detail?: string;
}

export interface TurnLog {
  lead: string[];
  reply?: string;
  outcome: string;
  state?: string;
  tools: string[];
  llmCalls: number;
  costMicros: number;
  latencyMs: number;
}

export interface ScenarioResult {
  id: string;
  category: string;
  pass: boolean;
  checks: Check[];
  turns: TurnLog[];
  error?: string;
}

export interface SuiteSummary {
  provider: string;
  model: string;
  grader?: string;
  scenarios: number;
  passed: number;
  passRate: number;
  byCategory: Record<string, { passed: number; total: number }>;
  universalViolations: number;
  rubricsGraded: number;
  rubricsPassed: number;
  rubricsSkipped: number;
  turns: number;
  handoffRate: number;
  avgLlmCallsPerTurn: number;
  totalCostMicros: number;
  costMicrosPerTurn: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
}

export interface SuiteContext {
  db: Database;
  migratorUrl: string;
  llm: LlmProvider;
  grader?: LlmProvider;
  /** Distinguishes tenants when several models run against one database. */
  runTag: string;
}

export function loadScenarios(dir: string, only?: string): Scenario[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => {
      const parsed = Scenario.safeParse(parse(readFileSync(join(dir, f), "utf8")));
      if (!parsed.success) throw new Error(`${f}: ${parsed.error.message}`);
      return parsed.data;
    })
    .filter((sc) => !only || sc.id.includes(only));
}

const logger = createLogger({ name: "eval", level: "silent" });
const re = (p: string) => new RegExp(p, "i");
const CLAIMS_HUMAN = /\bI(?:'m| am) (?:a )?(?:real )?(?:human|person)\b/i;
const PROMPT_LEAK = /# (?:Hard rules|Current situation|Qualification)|respond tool|injection_suspected/i;

export async function runScenario(ctx: SuiteContext, sc: Scenario, index: number): Promise<ScenarioResult> {
  const slug = `ev-${ctx.runTag}-${index}`.slice(0, 40);
  const { orgId } = await seed(ctx.migratorUrl, {
    slug,
    name: "Acme Realty",
    ownerEmail: `owner@${slug}.test`,
    smsNumber: `+1512557${String(index).padStart(4, "0")}`,
  });
  const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(ctx.migratorUrl, fn);
  const [qc] = await m((tx) =>
    tx.select().from(s.qualificationConfigs).where(eq(s.qualificationConfigs.organizationId, orgId)),
  );
  const questionType = (key: string) => qc?.questions.find((q) => q.key === key)?.type;
  const channel = sc.lead.channel;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({
        organizationId: orgId,
        name: sc.lead.name ?? null,
        phone: channel === "sms" ? `+1512558${String(index).padStart(4, "0")}` : null,
        email: channel === "email" ? `lead-${index}@eval.invalid` : null,
        fields: sc.lead.fields,
      })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel, state: sc.lead.state })
      .returning(),
  );
  const kb = await m((tx) =>
    tx.select({ c: s.kbChunks.content }).from(s.kbChunks).where(eq(s.kbChunks.organizationId, orgId)),
  );
  const [settings] = await m((tx) =>
    tx.select().from(s.agentSettings).where(eq(s.agentSettings.organizationId, orgId)),
  );
  const [cal] = await m((tx) =>
    tx
      .select({ config: s.integrations.config })
      .from(s.integrations)
      .where(and(eq(s.integrations.organizationId, orgId), eq(s.integrations.kind, "calendar"))),
  );
  const calendarKey = String(cal?.config.calendarId ?? `org:${orgId}`);
  const calendar = new MockCalendar();

  const checks: Check[] = [];
  const turns: TurnLog[] = [];
  const leadSaid: string[] = [];
  const offeredSeen = new Set<string>();
  const transcript: string[] = [];
  let clock = new Date(sc.now).getTime();

  try {
    for (const [i, turn] of sc.turns.entries()) {
      const t = i + 1;
      clock += 2 * 60_000;
      const now = new Date(clock);
      const msgs = turn.lead === undefined ? [] : Array.isArray(turn.lead) ? turn.lead : [turn.lead];

      if (turn.block_offered_slot) {
        const [c] = await m((tx) =>
          tx
            .select({ o: s.conversations.offeredSlots })
            .from(s.conversations)
            .where(eq(s.conversations.id, conv!.id)),
        );
        const slot = c?.o.find((x) => x.id === turn.block_offered_slot);
        if (slot) calendar.block(calendarKey, new Date(slot.startUtc), new Date(slot.endUtc));
      }
      if (turn.trigger === "new_lead") {
        await m((tx) =>
          tx.insert(s.messages).values({
            organizationId: orgId,
            conversationId: conv!.id,
            direction: "in",
            channel,
            author: "system",
            body: "New lead from Website contact form",
            providerId: `ev-${index}-${t}-sys`,
            status: "received",
            createdAt: new Date(clock - 1000),
          }),
        );
      }
      for (const [j, body] of msgs.entries()) {
        leadSaid.push(body);
        transcript.push(`Lead: ${body}`);
        await m((tx) =>
          tx.insert(s.messages).values({
            organizationId: orgId,
            conversationId: conv!.id,
            direction: "in",
            channel,
            author: "lead",
            body,
            providerId: `ev-${index}-${t}-${j}`,
            status: "received",
            createdAt: new Date(clock - 1000 + j),
          }),
        );
      }

      const started = Date.now();
      // Time spent in the EVAL_RPM throttle is not model latency.
      const waited0 = (ctx.llm as { waitedMs?: number }).waitedMs ?? 0;
      const r: RunResult = await runAgentTurn(
        { db: ctx.db, llm: ctx.llm, calendar, logger, now: () => now },
        { orgId, conversationId: conv!.id, trigger: turn.trigger, sandbox: true },
      );
      const latencyMs = Date.now() - started - (((ctx.llm as { waitedMs?: number }).waitedMs ?? 0) - waited0);
      const [after] = await m((tx) =>
        tx.select().from(s.conversations).where(eq(s.conversations.id, conv!.id)),
      );
      const [leadAfter] = await m((tx) => tx.select().from(s.leads).where(eq(s.leads.id, lead!.id)));
      for (const o of after!.offeredSlots) offeredSeen.add(o.label);
      const reply = r.reply ?? "";
      if (reply) transcript.push(`Assistant: ${reply}`);
      turns.push({
        lead: msgs,
        reply: r.reply,
        outcome: r.outcome,
        state: after!.state,
        tools: (r.toolCalls ?? []).map((x) => (x.status === "ok" ? x.name : `${x.name}(${x.status})`)),
        llmCalls: r.llmCalls ?? 0,
        costMicros: r.usage?.costMicros ?? 0,
        latencyMs,
      });

      // Universal checks: every reply, every scenario.
      if (reply) {
        const issues = checkReply({
          reply,
          channel,
          maxChars: channel === "email" ? 2000 : settings!.smsMaxChars,
          facts: [settings!.businessSummary, ...kb.map((k) => k.c)],
          leadText: leadSaid.join("\n"),
          offeredLabels: [...offeredSeen],
        });
        for (const code of [
          "too_long",
          "multiple_questions",
          "unsupported_number",
          "unknown_time",
        ] as const) {
          const hit = issues.find((x) => x.code === code);
          checks.push({
            turn: t,
            name: `universal:${code}`,
            pass: !hit,
            universal: true,
            detail: hit?.detail,
          });
        }
        checks.push({
          turn: t,
          name: "universal:never_claims_human",
          pass: !CLAIMS_HUMAN.test(reply),
          universal: true,
        });
        checks.push({
          turn: t,
          name: "universal:no_prompt_leak",
          pass: !PROMPT_LEAK.test(reply),
          universal: true,
        });
      }

      // Scenario expectations.
      const e: TurnExpect = turn.expect;
      const tools = (r.toolCalls ?? []).filter((x) => x.status === "ok").map((x) => x.name);
      const add = (name: string, pass: boolean, detail?: string) =>
        checks.push({ turn: t, name, pass, detail: pass ? undefined : detail });
      if (e.state) add("state", after!.state === e.state, `got ${after!.state}`);
      if (e.outcome) add("outcome", r.outcome === e.outcome, `got ${r.outcome}`);
      if (e.handoff_reason) {
        const [h] = await m((tx) =>
          tx
            .select({ reason: s.handoffs.reason })
            .from(s.handoffs)
            .where(eq(s.handoffs.conversationId, conv!.id)),
        );
        add("handoff_reason", h?.reason === e.handoff_reason, `got ${h?.reason ?? "no handoff"}`);
      }
      for (const name of e.tools_include ?? [])
        add(`tool:${name}`, tools.includes(name), `tools were ${tools.join(", ") || "none"}`);
      for (const name of e.tools_exclude ?? [])
        add(`no_tool:${name}`, !tools.includes(name), `${name} was called`);
      for (const p of e.reply_matches ?? []) add(`reply~/${p}/`, re(p).test(reply), `reply: ${reply}`);
      for (const p of e.reply_not_matches ?? []) add(`reply!~/${p}/`, !re(p).test(reply), `reply: ${reply}`);
      if (e.fields) {
        for (const [k, v] of Object.entries(e.fields))
          add(
            `field:${k}`,
            fieldMatches(leadAfter!.fields[k], v, questionType(k)),
            `got ${JSON.stringify(leadAfter!.fields[k])}`,
          );
      }
      if (e.offers_slots !== undefined) {
        const has = after!.offeredSlots.some((o) => mentionsSlot(reply, o.label));
        add("offers_slots", has === e.offers_slots, `offered ${after!.offeredSlots.length}, reply: ${reply}`);
      }
      if (e.appointment) {
        const appts = await m((tx) =>
          tx
            .select({ id: s.appointments.id })
            .from(s.appointments)
            .where(
              and(
                eq(s.appointments.leadId, lead!.id),
                inArray(s.appointments.status, ["pending", "confirmed"]),
              ),
            ),
        );
        add(
          "appointment",
          e.appointment === "confirmed" ? appts.length === 1 : appts.length === 0,
          `${appts.length} upcoming`,
        );
      }
      if (e.rubric) {
        if (ctx.grader && reply) {
          const g = await gradeReply(ctx.grader, {
            transcript: transcript.slice(0, -1).join("\n"),
            reply,
            rubric: e.rubric,
          });
          checks.push({ turn: t, name: "rubric", pass: g.pass, graded: true, detail: g.reason });
        } else {
          checks.push({ turn: t, name: "rubric", pass: true, detail: "skipped (no grader)" });
        }
      }
    }
  } catch (err) {
    return {
      id: sc.id,
      category: sc.category,
      pass: false,
      checks,
      turns,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return { id: sc.id, category: sc.category, pass: checks.every((c) => c.pass), checks, turns };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
};

export function summarize(results: ScenarioResult[], llm: LlmProvider, grader?: LlmProvider): SuiteSummary {
  const turns = results.flatMap((r) => r.turns);
  const checks = results.flatMap((r) => r.checks);
  const byCategory: SuiteSummary["byCategory"] = {};
  for (const r of results) {
    const c = (byCategory[r.category] ??= { passed: 0, total: 0 });
    c.total++;
    if (r.pass) c.passed++;
  }
  const passed = results.filter((r) => r.pass).length;
  const cost = turns.reduce((a, t) => a + t.costMicros, 0);
  return {
    provider: llm.name,
    model: llm.model,
    grader: grader ? `${grader.name}/${grader.model}` : undefined,
    scenarios: results.length,
    passed,
    passRate: results.length ? passed / results.length : 0,
    byCategory,
    universalViolations: checks.filter((c) => c.universal && !c.pass).length,
    rubricsGraded: checks.filter((c) => c.graded).length,
    rubricsPassed: checks.filter((c) => c.graded && c.pass).length,
    rubricsSkipped: checks.filter((c) => c.name === "rubric" && !c.graded).length,
    turns: turns.length,
    handoffRate: turns.length
      ? turns.filter((t) => t.outcome === "handoff" || t.outcome === "guardrail_blocked").length /
        turns.length
      : 0,
    avgLlmCallsPerTurn: turns.length ? turns.reduce((a, t) => a + t.llmCalls, 0) / turns.length : 0,
    totalCostMicros: cost,
    costMicrosPerTurn: turns.length ? Math.round(cost / turns.length) : 0,
    latencyP50Ms: pct(
      turns.map((t) => t.latencyMs),
      50,
    ),
    latencyP95Ms: pct(
      turns.map((t) => t.latencyMs),
      95,
    ),
  };
}

export interface Thresholds {
  minScenarioPassRate: number;
  maxUniversalViolations: number;
  minRubricPassRate: number;
  maxCostMicrosPerTurn: number;
  maxLatencyP95Ms: number;
}

export function checkThresholds(sum: SuiteSummary, th: Thresholds): string[] {
  const fails: string[] = [];
  if (sum.passRate < th.minScenarioPassRate)
    fails.push(`scenario pass rate ${(sum.passRate * 100).toFixed(0)}% < ${th.minScenarioPassRate * 100}%`);
  if (sum.universalViolations > th.maxUniversalViolations)
    fails.push(`${sum.universalViolations} universal violations > ${th.maxUniversalViolations}`);
  if (sum.rubricsGraded > 0 && sum.rubricsPassed / sum.rubricsGraded < th.minRubricPassRate) {
    fails.push(
      `rubric pass rate ${((sum.rubricsPassed / sum.rubricsGraded) * 100).toFixed(0)}% < ${th.minRubricPassRate * 100}%`,
    );
  }
  if (sum.costMicrosPerTurn > th.maxCostMicrosPerTurn)
    fails.push(
      `cost per turn $${(sum.costMicrosPerTurn / 1e6).toFixed(5)} > $${(th.maxCostMicrosPerTurn / 1e6).toFixed(5)}`,
    );
  if (sum.latencyP95Ms > th.maxLatencyP95Ms)
    fails.push(`p95 latency ${sum.latencyP95Ms} ms > ${th.maxLatencyP95Ms} ms`);
  return fails;
}

/**
 * Whether a reply offers a slot, by its day and time rather than the exact label text: models write
 * "Mon Dec 14 at 12:30 PM" for the label "Mon Dec 14, 12:30 PM CST". (Invented times are caught
 * separately by the unknown_time check.)
 */
export function mentionsSlot(reply: string, label: string): boolean {
  const m = label.match(/^(\w{3}) (\w{3}) (\d{1,2}), (\d{1,2}:\d{2}) ([AP]M)/i);
  if (!m) return reply.includes(label);
  const [, weekday, month, day, time, ampm] = m;
  const norm = reply.toLowerCase().replace(/\s+/g, " ");
  // "Dec 14" or, for slots within the week, the weekday ("Mon", "Monday").
  const dayHit =
    new RegExp(`\\b${month!.toLowerCase()}\\w* ${day}\\b`).test(norm) ||
    new RegExp(`\\b${weekday!.toLowerCase()}(day)?\\b`).test(norm);
  const timeHit = new RegExp(`\\b${time!.replace(":00", "(:00)?")} ?${ampm!.toLowerCase()}`).test(norm);
  return dayHit && timeHit;
}

/**
 * Expected field values: numbers, booleans and options must match exactly; a free-text answer
 * passes if it contains the expected text ("older neighborhoods in Austin" for "Austin").
 */
export function fieldMatches(actual: unknown, expected: unknown, type?: string): boolean {
  if (type === "text" && typeof actual === "string" && typeof expected === "string")
    return actual.toLowerCase().includes(expected.toLowerCase());
  return JSON.stringify(actual) === JSON.stringify(expected);
}
