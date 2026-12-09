import { createLlm, runAgentTurn, type AgentDeps } from "@repo/agent";
import { MockCalendar } from "@repo/integrations";
import type { WorkerEnv } from "../env";

/** LLM and calendar for the agent. Real calendars (Google, Microsoft) arrive in Phase 4. */
export function createAgentAdapters(env: WorkerEnv) {
  const pricing =
    env.LLM_PRICE_INPUT_PER_MTOK !== undefined && env.LLM_PRICE_OUTPUT_PER_MTOK !== undefined
      ? { inputPerMTok: env.LLM_PRICE_INPUT_PER_MTOK, outputPerMTok: env.LLM_PRICE_OUTPUT_PER_MTOK }
      : undefined;
  return {
    llm: createLlm({
      provider: env.LLM_PROVIDER,
      model: env.LLM_MODEL,
      apiKey: env.LLM_API_KEY,
      pricing,
      appName: "lead-automation",
    }),
    calendar: new MockCalendar(),
  };
}

export async function processAgent(
  deps: AgentDeps,
  job: {
    orgId: string;
    conversationId: string;
    trigger: Parameters<typeof runAgentTurn>[1]["trigger"];
    isLast: boolean;
    traceId?: string;
  },
) {
  const r = await runAgentTurn(deps, {
    orgId: job.orgId,
    conversationId: job.conversationId,
    trigger: job.trigger,
    isLastAttempt: job.isLast,
    traceId: job.traceId,
  });
  return { outcome: r.outcome, reason: r.reason, runId: r.runId };
}
