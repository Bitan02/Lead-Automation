import { z } from "zod";

/**
 * Environment config. Each app composes the sections it needs and calls `loadEnv` once at boot.
 * Boot fails fast with a list of the bad keys (never their values).
 */

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

export const baseEnv = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  SERVICE_NAME: z.string().default("lead-automation"),
});

export const dbEnv = z.object({
  /** Connection for the app role (`app_user`, no BYPASSRLS). */
  DATABASE_URL: z.url(),
  /** Owner role: migrations and seed only. */
  /** `app_system` role: cross-tenant scans (outbox relay, scheduler, inbound routing) and Better Auth. */
  DATABASE_SYSTEM_URL: z.url(),
  /** Owner role: migrations and seed only. */
  DATABASE_MIGRATOR_URL: z.url().optional(),
});

export const redisEnv = z.object({
  REDIS_URL: z.url().default("redis://localhost:56379"),
});

export const authEnv = z.object({
  BETTER_AUTH_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** Public URL the browser uses to reach the API (through the web app's rewrite). */
  BETTER_AUTH_URL: z.url(),
  WEB_ORIGIN: z.url(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
});

/** Platform email (auth links, staff alerts). Local: Mailpit. */
export const emailEnv = z.object({
  SMTP_URL: z.string().default("smtp://localhost:51025"),
  EMAIL_FROM: z.string().default("Lead Automation <no-reply@localhost>"),
});

export const cryptoEnv = z.object({
  /** Comma-separated `version:base64key` pairs, each key 32 bytes. e.g. `1:abc...=,2:def...=` */
  ENCRYPTION_KEYS: z.string().min(1),
  ENCRYPTION_ACTIVE_KEY_VERSION: z.coerce.number().int().positive(),
});

export const providerEnv = z.object({
  /** `mock` runs everything locally with zero API keys. */
  MESSAGING_PROVIDER: z.enum(["mock", "twilio"]).default("mock"),
  EMAIL_PROVIDER: z.enum(["mock", "resend"]).default("mock"),
  CALENDAR_PROVIDER: z.enum(["mock", "google", "calcom"]).default("mock"),
  CRM_PROVIDER: z.enum(["mock", "hubspot"]).default("mock"),
  LLM_PROVIDER: z.enum(["mock", "openrouter", "gemini", "mistral", "groq"]).default("mock"),
  LLM_MODEL: z.string().optional(),
  /** Gemini only: "low" (default, faster replies), "high", or "default" (the model's own choice). */
  LLM_THINKING_LEVEL: z.enum(["low", "high", "default"]).optional(),
  /** LLM_PROVIDER=mock only: simulated model response time in ms (load tests). */
  LLM_MOCK_LATENCY_MS: z.coerce.number().int().min(0).optional(),
  LLM_API_KEY: z.string().optional(),
  /** USD per million tokens, for cost tracking when the provider doesn't report cost (OpenRouter does). */
  LLM_PRICE_INPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  LLM_PRICE_OUTPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  /** Default sender for email when a tenant has none configured. */
  RESEND_FROM: z.string().optional(),
});

export const webhookEnv = z.object({
  /**
   * The public base URL providers call (Twilio signs the exact URL it requested, so behind a
   * proxy we must rebuild it from this, not from the Host header).
   */
  PUBLIC_API_URL: z.url().default("http://localhost:4000"),
  /** Accept unsigned inbound messages at /webhooks/mock/* (simulator, e2e). Off in production unless set. */
  MOCK_WEBHOOKS_ENABLED: bool.optional(),
  /** Serve the OpenAPI UI at /docs. Off in production unless set. */
  API_DOCS_ENABLED: bool.optional(),
});

export const otelEnv = z.object({
  OTEL_ENABLED: bool.default(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
});

export class EnvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join("\n  - ")}`);
    this.name = "EnvError";
  }
}

export function loadEnv<S extends z.ZodType>(schema: S, source: NodeJS.ProcessEnv = process.env): z.infer<S> {
  // Treat empty strings as unset so `.env` files with `KEY=` behave as expected.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ""));
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    throw new EnvError(result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  }
  return result.data;
}
