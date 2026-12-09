import {
  authEnv,
  baseEnv,
  cryptoEnv,
  dbEnv,
  loadEnv,
  otelEnv,
  providerEnv,
  redisEnv,
  webhookEnv,
} from "@repo/shared/env";
import { z } from "zod";

export const apiEnvSchema = baseEnv
  .extend(dbEnv.shape)
  .extend(redisEnv.shape)
  .extend(authEnv.shape)
  .extend(otelEnv.shape)
  .extend(cryptoEnv.shape)
  .extend(providerEnv.shape)
  .extend(webhookEnv.shape)
  .extend({
    API_PORT: z.coerce.number().int().default(4000),
    API_HOST: z.string().default("0.0.0.0"),
    SMTP_URL: z.string().default("smtp://localhost:51025"),
    EMAIL_FROM: z.string().default("Lead Automation <no-reply@localhost>"),
    /** Requests per minute per IP on auth routes. */
    AUTH_RATE_LIMIT_PER_MIN: z.coerce.number().int().default(30),
    API_RATE_LIMIT_PER_MIN: z.coerce.number().int().default(300),
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export const loadApiEnv = (source: NodeJS.ProcessEnv = process.env): ApiEnv => loadEnv(apiEnvSchema, source);
