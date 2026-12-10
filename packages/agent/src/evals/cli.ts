/**
 * pnpm eval: run the scenario suite against a fresh Postgres (Testcontainers, needs Docker).
 *
 *   pnpm eval                                   # model from LLM_PROVIDER / LLM_MODEL (mock by default)
 *   pnpm eval --only book                       # scenarios whose id contains "book"
 *   pnpm eval --models gemini:<id>,groq:<id>,openrouter:<id>,mistral:<id>   # comparison report
 *   GRADER=openrouter:<id> pnpm eval            # also grade rubrics with an LLM judge
 *   EVAL_VERBOSE=1 pnpm eval ...                # print every tool call and result
 *   EVAL_RPM=10 pnpm eval ...                   # at most 10 model calls a minute (free tiers)
 *
 * API keys: GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY / MISTRAL_API_KEY, else LLM_API_KEY.
 * Writes evals/results/<stamp>-<provider>-<model>.json (and compare-<stamp>.md); exits 1 when a
 * threshold in evals/thresholds.json is missed.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createDatabase } from "@repo/db";
import { startTestDatabase } from "@repo/db/testing";
import { createLlm, type LlmConfig } from "../llm";
import type { LlmProvider } from "../llm/types";
import {
  checkThresholds,
  loadScenarios,
  runScenario,
  summarize,
  type ScenarioResult,
  type SuiteSummary,
  type Thresholds,
} from "./run";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../evals");
const { values: args } = parseArgs({ options: { only: { type: "string" }, models: { type: "string" } } });

function llmFrom(spec: string): LlmProvider {
  const [provider, ...rest] = spec.split(":");
  const model = rest.join(":") || undefined;
  if (provider === "mock") return createLlm({ provider: "mock" });
  if (provider !== "openrouter" && provider !== "gemini" && provider !== "mistral" && provider !== "groq")
    throw new Error(`unknown provider in "${spec}"`);
  const apiKey = process.env[`${provider.toUpperCase()}_API_KEY`] || process.env.LLM_API_KEY || undefined;
  const thinkingLevel = process.env.LLM_THINKING_LEVEL as LlmConfig["thinkingLevel"];
  const llm = createLlm({
    provider,
    model,
    apiKey,
    thinkingLevel,
    appName: "lead-automation-evals",
  } satisfies LlmConfig);
  const rpm = Number(process.env.EVAL_RPM || 0);
  const seen = process.env.EVAL_VERBOSE ? verbose(llm) : llm;
  return rpm > 0 ? throttle(seen, 60_000 / rpm) : seen;
}

/** EVAL_RPM=n: space calls at least 60/n seconds apart, for free tiers' per-minute limits. */
function throttle(llm: LlmProvider, gapMs: number): LlmProvider & { waitedMs: number } {
  let next = 0;
  const t = {
    name: llm.name,
    model: llm.model,
    /** Total time spent waiting; the runner subtracts it from turn latency. */
    waitedMs: 0,
    async complete(req: Parameters<LlmProvider["complete"]>[0]) {
      const wait = next - Date.now();
      next = Math.max(next, Date.now()) + gapMs;
      if (wait > 0) {
        t.waitedMs += wait;
        await new Promise((r) => setTimeout(r, wait));
      }
      return llm.complete(req);
    },
  };
  return t;
}

/** EVAL_VERBOSE=1: print every tool call and the tool result the model saw, for debugging. */
function verbose(llm: LlmProvider): LlmProvider {
  return {
    name: llm.name,
    model: llm.model,
    async complete(req) {
      const last = req.messages.at(-1);
      if (last?.role === "tool")
        process.stdout.write(`      <- ${last.name}: ${last.content.slice(0, 300)}
`);
      if (last?.role === "user")
        process.stdout.write(`    lead: ${last.content.slice(0, 200)}
`);
      const r = await llm.complete(req);
      for (const c of r.toolCalls)
        process.stdout.write(`      -> ${c.name} ${JSON.stringify(c.args).slice(0, 300)}
`);
      return r;
    },
  };
}

const usd = (micros: number) => `$${(micros / 1e6).toFixed(4)}`;

function printSummary(sum: SuiteSummary, results: ScenarioResult[]) {
  const out = process.stdout;
  out.write(`\n${sum.provider}/${sum.model}\n`);
  for (const r of results) {
    out.write(`  ${r.pass ? "PASS" : "FAIL"}  ${r.category.padEnd(9)} ${r.id}\n`);
    if (r.error) out.write(`        error: ${r.error}\n`);
    for (const c of r.checks.filter((x) => !x.pass))
      out.write(`        turn ${c.turn} ${c.name}: ${c.detail ?? ""}\n`);
  }
  out.write(
    `  ${sum.passed}/${sum.scenarios} scenarios (${(sum.passRate * 100).toFixed(0)}%), ` +
      `${sum.universalViolations} universal violations, ` +
      `rubrics ${sum.rubricsGraded ? `${sum.rubricsPassed}/${sum.rubricsGraded}` : `skipped (${sum.rubricsSkipped})`}, ` +
      `handoff rate ${(sum.handoffRate * 100).toFixed(0)}%, ${sum.avgLlmCallsPerTurn.toFixed(1)} LLM calls/turn, ` +
      `cost ${usd(sum.totalCostMicros)} (${usd(sum.costMicrosPerTurn)}/turn), p50 ${sum.latencyP50Ms} ms, p95 ${sum.latencyP95Ms} ms\n`,
  );
}

function comparison(rows: SuiteSummary[]): string {
  const cats = [...new Set(rows.flatMap((r) => Object.keys(r.byCategory)))].sort();
  const head = [
    "Model",
    "Pass",
    ...cats,
    "Violations",
    "Rubrics",
    "Handoff",
    "Calls/turn",
    "Cost/turn",
    "p50",
    "p95",
  ];
  const lines = rows.map((r) =>
    [
      `${r.provider}/${r.model}`,
      `${r.passed}/${r.scenarios}`,
      ...cats.map((c) => (r.byCategory[c] ? `${r.byCategory[c].passed}/${r.byCategory[c].total}` : "-")),
      String(r.universalViolations),
      r.rubricsGraded ? `${r.rubricsPassed}/${r.rubricsGraded}` : "n/a",
      `${(r.handoffRate * 100).toFixed(0)}%`,
      r.avgLlmCallsPerTurn.toFixed(1),
      usd(r.costMicrosPerTurn),
      `${r.latencyP50Ms} ms`,
      `${r.latencyP95Ms} ms`,
    ].join(" | "),
  );
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...lines.map((l) => `| ${l} |`),
  ].join("\n");
}

async function main() {
  const specs = (args.models ?? `${process.env.LLM_PROVIDER || "mock"}:${process.env.LLM_MODEL ?? ""}`)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const llms = specs.map(llmFrom);
  const grader = process.env.GRADER ? llmFrom(process.env.GRADER) : undefined;
  const scenarios = loadScenarios(join(root, "scenarios"), args.only);
  const thresholds = JSON.parse(readFileSync(join(root, "thresholds.json"), "utf8")) as Thresholds;
  process.stdout.write(`${scenarios.length} scenarios, ${llms.length} model(s); starting Postgres...\n`);

  const tdb = await startTestDatabase();
  const db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  mkdirSync(join(root, "results"), { recursive: true });
  const summaries: SuiteSummary[] = [];
  let failed = false;
  try {
    for (const [mi, llm] of llms.entries()) {
      const results: ScenarioResult[] = [];
      for (const [i, sc] of scenarios.entries()) {
        results.push(
          await runScenario({ db, migratorUrl: tdb.migratorUrl, llm, grader, runTag: `m${mi}` }, sc, i + 1),
        );
      }
      const sum = summarize(results, llm, grader);
      summaries.push(sum);
      printSummary(sum, results);
      const misses = checkThresholds(sum, thresholds);
      if (misses.length) {
        failed = true;
        process.stdout.write(`  THRESHOLDS MISSED: ${misses.join("; ")}\n`);
      }
      const file = join(root, "results", `${stamp}-${llm.name}-${llm.model.replace(/[^\w.-]+/g, "_")}.json`);
      writeFileSync(file, JSON.stringify({ summary: sum, thresholds, misses, results }, null, 2));
      process.stdout.write(`  results: ${file}\n`);
    }
    if (llms.length > 1) {
      const md = `# Model comparison ${stamp}\n\n${scenarios.length} scenarios, grader: ${grader ? `${grader.name}/${grader.model}` : "none"}.\n\n${comparison(summaries)}\n`;
      const file = join(root, "results", `compare-${stamp}.md`);
      writeFileSync(file, md);
      process.stdout.write(`\n${md}\nreport: ${file}\n`);
    }
  } finally {
    await db.close();
    await tdb.stop();
  }
  if (failed) process.exitCode = 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`eval failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
