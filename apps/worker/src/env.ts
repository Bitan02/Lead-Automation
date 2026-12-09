import { baseEnv, dbEnv, loadEnv, otelEnv, providerEnv, redisEnv, webhookEnv } from "@repo/shared/env";
import { z } from "zod";

export const workerEnvSchema = baseEnv
  .extend(dbEnv.shape)
  .extend(redisEnv.shape)
  .extend(providerEnv.shape)
  .extend(otelEnv.shape)
  .extend(webhookEnv.shape)
  .extend({
    /** Port for /healthz and /metrics (Prometheus). */
    WORKER_METRICS_PORT: z.coerce.number().int().default(4100),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(10),
    /** Agent runs hold a DB transaction across LLM calls: keep this below the pool size. */
    AGENT_CONCURRENCY: z.coerce.number().int().min(1).default(4),
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export const loadWorkerEnv = (source: NodeJS.ProcessEnv = process.env): WorkerEnv =>
  loadEnv(workerEnvSchema, source);
