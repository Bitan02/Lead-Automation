import { eq, schema, type Database } from "@repo/db";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../plugins/errors";
import type { TenantGuard } from "../plugins/tenant";

const Organization = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
  monthlyLlmBudgetCents: z.number().int(),
  /** Null until the onboarding wizard is finished. */
  onboardedAt: z.date().nullable(),
});

export const meRoutes =
  (deps: { db: Database; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/me",
      {
        preValidation: deps.requireTenant(),
        schema: {
          tags: ["account"],
          summary: "Current user, active organization and role",
          response: {
            200: z.object({
              user: z.object({ id: z.uuid(), name: z.string(), email: z.string() }),
              organization: Organization,
              role: z.string(),
            }),
          },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const [org] = await tx
            .select()
            .from(schema.organizations)
            .where(eq(schema.organizations.id, t.orgId));
          const [user] = await tx
            .select({ id: schema.users.id, name: schema.users.name, email: schema.users.email })
            .from(schema.users)
            .where(eq(schema.users.id, t.userId));
          if (!org || !user) throw notFound("Organization");
          return { user, organization: org, role: t.role };
        });
      },
    );

    app.patch(
      "/v1/organization",
      {
        preValidation: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["account"],
          summary: "Update organization settings",
          body: z
            .object({
              name: z.string().min(1).max(120).optional(),
              timezone: z
                .string()
                .refine((tz) => Intl.supportedValuesOf("timeZone").includes(tz), "must be an IANA time zone")
                .optional(),
              monthlyLlmBudgetCents: z.number().int().min(0).max(10_000_000).optional(),
            })
            .strict(),
          response: { 200: Organization },
        },
      },
      async (req) => {
        const t = req.tenant!;
        return deps.db.withTenant(t.orgId, async (tx) => {
          const [before] = await tx
            .select()
            .from(schema.organizations)
            .where(eq(schema.organizations.id, t.orgId));
          const [after] = await tx
            .update(schema.organizations)
            .set(req.body)
            .where(eq(schema.organizations.id, t.orgId))
            .returning();
          if (!before || !after) throw notFound("Organization");
          await tx.insert(schema.auditLog).values({
            organizationId: t.orgId,
            actorUserId: t.userId,
            action: "organization.updated",
            targetType: "organization",
            targetId: t.orgId,
            diff: Object.fromEntries(
              Object.keys(req.body).map((k) => [
                k,
                { from: before[k as keyof typeof before], to: after[k as keyof typeof after] },
              ]),
            ),
            ip: req.ip,
          });
          return after;
        });
      },
    );
  };
