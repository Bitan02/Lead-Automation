import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { Auth } from "@repo/auth/server";
import type { Database } from "@repo/db";
import { newId, runWithContext } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";
import { fromNodeHeaders } from "better-auth/node";
import Fastify, { type FastifyBaseLogger } from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Redis } from "ioredis";
import { registerCsrf } from "./plugins/csrf";
import { registerErrorHandler } from "./plugins/errors";
import { createTenantGuard, TENANT_GUARD, type RouteAccess } from "./plugins/tenant";
import { adminRoutes } from "./routes/admin";
import { analyticsRoutes } from "./routes/analytics";
import { eventRoutes, InboxHub } from "./routes/events";
import { sandboxRoutes } from "./routes/sandbox";
import { settingsRoutes } from "./routes/settings";
import { conversationRoutes } from "./routes/conversations";
import { healthRoutes } from "./routes/health";
import { integrationRoutes, type IntegrationDeps } from "./routes/integrations";
import { leadRoutes } from "./routes/leads";
import { meRoutes } from "./routes/me";
import { webhookRoutes, type WebhookDeps } from "./routes/webhooks";

export interface ServerDeps {
  db: Database;
  redis: Redis;
  auth: Auth;
  logger: Logger;
  webOrigin: string;
  authRateLimitPerMin: number;
  apiRateLimitPerMin: number;
  /** Serve the OpenAPI UI at /docs (off in production unless asked for). Default true. */
  apiDocs?: boolean;
  /** Trust X-Forwarded-* from the reverse proxy in front of us. */
  trustProxy?: boolean;
  producer: WebhookDeps["producer"];
  keyRing: WebhookDeps["keyRing"];
  webhooks: Omit<WebhookDeps, "db" | "producer" | "keyRing">;
  integrations: Pick<
    IntegrationDeps,
    "stateSecret" | "google" | "fetch" | "calcomBaseUrl" | "hubspotBaseUrl"
  >;
}

export async function buildServer(deps: ServerDeps) {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && /^[\w-]{8,64}$/.test(incoming) ? incoming : newId();
    },
    trustProxy: deps.trustProxy ?? false,
    bodyLimit: 1_048_576,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Every log line for this request carries reqId (and orgId once known).
  app.addHook("onRequest", (req, reply, done) => {
    reply.header("x-request-id", req.id);
    runWithContext({ reqId: req.id }, done);
  });

  registerErrorHandler(app);
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: [deps.webOrigin], credentials: true });
  await app.register(rateLimit, {
    global: true,
    max: deps.apiRateLimitPerMin,
    timeWindow: "1 minute",
    redis: deps.redis,
    nameSpace: "rl:",
    allowList: (req) => req.url === "/healthz" || req.url === "/readyz",
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: { code: "rate_limited", message: `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s` },
    }),
  });
  registerCsrf(app, { allowedOrigins: [deps.webOrigin], exemptPrefixes: ["/webhooks/", "/api/auth/"] });

  await app.register(swagger, {
    openapi: {
      info: { title: "Lead Automation API", version: "0.1.0" },
      components: {
        securitySchemes: { session: { type: "apiKey", in: "cookie", name: "better-auth.session_token" } },
      },
    },
    transform: jsonSchemaTransform,
  });
  if (deps.apiDocs ?? true) await app.register(swaggerUi, { routePrefix: "/docs" });

  // Better Auth (sign-up/in, sessions, organizations, invitations, magic links).
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    config: { rateLimit: { max: deps.authRateLimitPerMin, timeWindow: "1 minute" } },
    schema: { hide: true },
    async handler(req, reply) {
      const url = new URL(req.url, `${req.protocol}://${req.headers.host ?? "localhost"}`);
      const hasBody = req.method !== "GET" && req.body !== undefined && req.body !== null;
      const res = await deps.auth.handler(
        new Request(url, {
          method: req.method,
          headers: fromNodeHeaders(req.headers),
          body: hasBody ? JSON.stringify(req.body) : undefined,
        }),
      );
      reply.status(res.status);
      res.headers.forEach((value, key) => {
        if (key.toLowerCase() !== "set-cookie") reply.header(key, value);
      });
      const cookies = res.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(res.body ? await res.text() : null);
    },
  });

  // Route table with the permission each route needs, for the authorization matrix test.
  const routeAccess: RouteAccess[] = [];
  app.addHook("onRoute", (r) => {
    const hooks = [r.preValidation, r.preHandler].flat().filter(Boolean) as unknown as Array<
      Record<symbol, unknown>
    >;
    const guard = hooks.find((h) => TENANT_GUARD in h);
    for (const method of [r.method].flat())
      if (method !== "HEAD")
        routeAccess.push({
          method,
          url: r.url,
          permission: guard ? (guard[TENANT_GUARD] as RouteAccess["permission"]) : null,
        });
  });
  app.decorate("routeAccess", routeAccess);

  const requireTenant = createTenantGuard({ auth: deps.auth, db: deps.db });
  await app.register(healthRoutes({ db: deps.db, redis: deps.redis }));
  await app.register(meRoutes({ db: deps.db, requireTenant }));
  await app.register(leadRoutes({ db: deps.db, requireTenant }));
  await app.register(conversationRoutes({ db: deps.db, producer: deps.producer, requireTenant }));
  await app.register(adminRoutes({ db: deps.db, producer: deps.producer, requireTenant }));
  await app.register(settingsRoutes({ db: deps.db, requireTenant }));
  await app.register(analyticsRoutes({ db: deps.db, requireTenant }));
  await app.register(sandboxRoutes({ db: deps.db, producer: deps.producer, requireTenant }));

  const hub = new InboxHub(deps.db, deps.logger);
  await hub.start();
  app.addHook("onClose", () => hub.stop());
  await app.register(eventRoutes({ hub, requireTenant }));
  await app.register(
    integrationRoutes({
      db: deps.db,
      keyRing: deps.keyRing,
      requireTenant,
      webOrigin: deps.webOrigin,
      publicApiUrl: deps.webhooks.publicApiUrl,
      ...deps.integrations,
    }),
  );
  await app.register(
    webhookRoutes({ db: deps.db, producer: deps.producer, keyRing: deps.keyRing, ...deps.webhooks }),
  );

  return app;
}
export type App = Awaited<ReturnType<typeof buildServer>>;
