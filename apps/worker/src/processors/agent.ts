import { createCalendarResolver, createLlm, runAgentTurn, type AgentDeps } from "@repo/agent";
import { eq, schema as s, type Database } from "@repo/db";
import type { Logger } from "@repo/shared/logger";
import { parseKeyRing } from "@repo/shared/crypto";
import type { WorkerEnv } from "../env";

/** LLM and per-tenant calendars for the agent. */
export function createAgentAdapters(env: WorkerEnv, db: Database, logger: Logger) {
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
      mockLatencyMs: env.LLM_MOCK_LATENCY_MS,
      thinkingLevel: env.LLM_THINKING_LEVEL,
      onRetry: (info) => logger.warn({ ...info, provider: env.LLM_PROVIDER }, "LLM call retried"),
    }),
    calendars: createCalendarResolver({
      keyRing: parseKeyRing(env.ENCRYPTION_KEYS, env.ENCRYPTION_ACTIVE_KEY_VERSION),
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
          : undefined,
      // Revoked access: stop using the connection until the owner reconnects it.
      onAuthRevoked: async (integrationId, err) => {
        logger.warn({ integrationId, err: err.message }, "calendar access revoked");
        await db.withSystem((tx) =>
          tx.update(s.integrations).set({ status: "error" }).where(eq(s.integrations.id, integrationId)),
        );
      },
    }),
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
