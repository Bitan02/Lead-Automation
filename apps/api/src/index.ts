import { createSmtpSender } from "@repo/integrations";
import { createAuth } from "@repo/auth/server";
import { createDatabase } from "@repo/db";
import { Producer } from "@repo/queue";
import { parseKeyRing } from "@repo/shared/crypto";
import { createLogger } from "@repo/shared/logger";
import { Redis } from "ioredis";
import { loadApiEnv } from "./env";
import { buildServer } from "./server";

export { buildServer } from "./server";

/**
 * Starts the API. Exported (not just run from main.ts) so a single-process deployment can start
 * the API and the worker together on a free host (see ADR-0016).
 */
export async function startApi(env = loadApiEnv()) {
  const logger = createLogger({ name: "api", level: env.LOG_LEVEL, pretty: env.NODE_ENV === "development" });
  const db = createDatabase({ url: env.DATABASE_URL, systemUrl: env.DATABASE_SYSTEM_URL });
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });
  // BullMQ needs its own connection with maxRetriesPerRequest: null (blocking commands).
  const queueRedis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const producer = new Producer(queueRedis);
  const auth = createAuth({
    db,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: [env.WEB_ORIGIN],
    sendEmail: createSmtpSender(env.SMTP_URL, env.EMAIL_FROM),
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : undefined,
    production: env.NODE_ENV === "production",
  });

  const app = await buildServer({
    db,
    redis,
    auth,
    logger,
    webOrigin: env.WEB_ORIGIN,
    authRateLimitPerMin: env.AUTH_RATE_LIMIT_PER_MIN,
    apiRateLimitPerMin: env.API_RATE_LIMIT_PER_MIN,
    trustProxy: env.NODE_ENV === "production",
    apiDocs: env.API_DOCS_ENABLED ?? env.NODE_ENV !== "production",
    producer,
    keyRing: parseKeyRing(env.ENCRYPTION_KEYS, env.ENCRYPTION_ACTIVE_KEY_VERSION),
    webhooks: {
      publicApiUrl: env.PUBLIC_API_URL,
      twilioAuthToken: env.TWILIO_AUTH_TOKEN,
      resendWebhookSecret: env.RESEND_WEBHOOK_SECRET,
      mockEnabled: env.MOCK_WEBHOOKS_ENABLED ?? env.NODE_ENV !== "production",
    },
    integrations: {
      stateSecret: env.BETTER_AUTH_SECRET,
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
          : undefined,
    },
  });
  await app.listen({ port: env.API_PORT, host: env.API_HOST });

  const stop = async () => {
    await app.close();
    await producer.close();
    await Promise.allSettled([db.close(), redis.quit(), queueRedis.quit()]);
  };
  return { app, stop };
}
