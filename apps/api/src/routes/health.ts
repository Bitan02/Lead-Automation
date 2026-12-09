import type { Database } from "@repo/db";
import type { Redis } from "ioredis";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";

export const healthRoutes =
  (deps: { db: Database; redis: Redis }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/healthz",
      {
        schema: {
          tags: ["health"],
          summary: "Liveness",
          response: { 200: z.object({ status: z.literal("ok") }) },
        },
      },
      async () => ({ status: "ok" as const }),
    );

    app.get(
      "/readyz",
      {
        schema: {
          tags: ["health"],
          summary: "Readiness: database and Redis reachable",
          response: {
            200: z.object({
              status: z.enum(["ready", "not_ready"]),
              checks: z.record(z.string(), z.enum(["ok", "fail"])),
            }),
            503: z.object({
              status: z.enum(["ready", "not_ready"]),
              checks: z.record(z.string(), z.enum(["ok", "fail"])),
            }),
          },
        },
      },
      async (_req, reply) => {
        const check = async (fn: () => Promise<unknown>) => {
          try {
            await withTimeout(fn(), 2_000);
            return "ok" as const;
          } catch {
            return "fail" as const;
          }
        };
        const checks = {
          database: await check(() => deps.db.ping()),
          redis: await check(() => deps.redis.ping()),
        };
        const ready = Object.values(checks).every((c) => c === "ok");
        return reply.status(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks });
      },
    );
  };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms).unref()),
  ]);
}
