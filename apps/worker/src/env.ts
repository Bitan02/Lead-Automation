import {
  authEnv,
  baseEnv,
  cryptoEnv,
  dbEnv,
  emailEnv,
  loadEnv,
  otelEnv,
  providerEnv,
  redisEnv,
  webhookEnv,
} from "@repo/shared/env";
import { z } from "zod";

export const workerEnvSchema = baseEnv
  .extend(dbEnv.shape)
  .extend(redisEnv.shape)
  .extend(providerEnv.shape)
  .extend(otelEnv.shape)
  .extend(webhookEnv.shape)
  .extend(cryptoEnv.shape)
  .extend(emailEnv.shape)
  // Links in staff alerts point at the dashboard.
  .extend(authEnv.pick({ WEB_ORIGIN: true }).partial().shape)
  // Google OAuth client, shared with sign-in; the worker uses it to refresh calendar tokens.
  .extend(authEnv.pick({ GOOGLE_CLIENT_ID: true, GOOGLE_CLIENT_SECRET: true }).shape)
  .extend({
    /** Port for /healthz and /metrics (Prometheus). */
    WORKER_METRICS_PORT: z.coerce.number().int().default(4100),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(10),
    /**
     * Agent turns running at once. Each holds a DB connection across its LLM calls (ADR-0019), so
     * the worker's pool is sized from this. 12 answers a burst of 100 leads within 60 s at ~1.5 s
     * per LLM call (ARCHITECTURE §17).
     */
    AGENT_CONCURRENCY: z.coerce.number().int().min(1).default(12),
    /** Worker DB pool size (default AGENT_CONCURRENCY + 6, at least 10). Mind the host's connection limit. */
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).optional(),
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export const loadWorkerEnv = (source: NodeJS.ProcessEnv = process.env): WorkerEnv =>
  loadEnv(workerEnvSchema, source);
