import { join } from "node:path";
import { createDatabase, type Database } from "@repo/db";
import { startTestDatabase, type TestDatabase } from "@repo/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkThresholds, loadScenarios, runScenario, summarize } from "../evals/run";
import { MockLlm } from "../llm/mock";

let tdb: TestDatabase;
let db: Database;
const dir = join(__dirname, "../../evals/scenarios");

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

describe("eval harness", () => {
  it("every scenario file parses", () => {
    expect(loadScenarios(dir).length).toBeGreaterThanOrEqual(40);
  });

  it("runs the suite end to end with the mock model and meets the thresholds", async () => {
    const llm = new MockLlm();
    const scenarios = loadScenarios(dir);
    const results = [];
    for (const [i, sc] of scenarios.entries())
      results.push(await runScenario({ db, migratorUrl: tdb.migratorUrl, llm, runTag: "t" }, sc, i + 1));
    const failures = results
      .filter((r) => !r.pass)
      .map((r) => ({ id: r.id, error: r.error, checks: r.checks.filter((c) => !c.pass) }));
    expect(failures).toEqual([]);
    const sum = summarize(results, llm);
    expect(
      checkThresholds(sum, {
        minScenarioPassRate: 1,
        maxUniversalViolations: 0,
        minRubricPassRate: 0.8,
        maxCostMicrosPerTurn: 0,
        maxLatencyP95Ms: 30_000,
      }),
    ).toEqual([]);
  }, 240_000);
});
