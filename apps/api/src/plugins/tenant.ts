import { roleHas, type Permission } from "@repo/auth/permissions";
import type { Auth } from "@repo/auth/server";
import { and, eq, schema, type Database } from "@repo/db";
import { extendContext } from "@repo/shared";
import type { FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { forbidden, unauthorized } from "./errors";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
}

declare module "fastify" {
  interface FastifyRequest {
    tenant?: TenantContext;
  }
}

/**
 * Resolves the signed-in user and their active organization, and checks the membership in the
 * database (inside the tenant's RLS scope). Returns a preHandler that also enforces `permission`.
 */
export function createTenantGuard(deps: { auth: Auth; db: Database }) {
  return function requireTenant(permission?: Permission) {
    return async (req: FastifyRequest) => {
      const session = await deps.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) throw unauthorized();
      const orgId = session.session.activeOrganizationId;
      if (!orgId) throw forbidden("Select an organization first");

      const [member] = await deps.db.withTenant(orgId, (tx) =>
        tx
          .select({ role: schema.memberships.role })
          .from(schema.memberships)
          .where(
            and(eq(schema.memberships.organizationId, orgId), eq(schema.memberships.userId, session.user.id)),
          ),
      );
      if (!member) throw forbidden("You are not a member of this organization");
      if (permission && !roleHas(member.role, permission)) throw forbidden();

      req.tenant = { orgId, userId: session.user.id, role: member.role };
      extendContext({ orgId });
    };
  };
}

export type TenantGuard = ReturnType<typeof createTenantGuard>;
