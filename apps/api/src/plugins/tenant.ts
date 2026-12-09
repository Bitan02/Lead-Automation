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
  interface FastifyInstance {
    routeAccess: RouteAccess[];
  }
}

/** Marks a guard function with the permission it enforces. */
export const TENANT_GUARD = Symbol("tenantGuard");

/** Which permission each route requires; `null` means public (no session needed). */
export interface RouteAccess {
  method: string;
  url: string;
  permission: Permission | null;
}

/**
 * Resolves the signed-in user and their active organization, and checks the membership in the
 * database (inside the tenant's RLS scope). Returns a preHandler that also enforces `permission`.
 */
export function createTenantGuard(deps: { auth: Auth; db: Database }) {
  return function requireTenant(permission?: Permission) {
    const guard = async (req: FastifyRequest) => {
      // Runs as preValidation: anonymous callers get 401 before any input validation.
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
    // Tagged so the server can list which permission each route needs (authorization tests).
    return Object.assign(guard, { [TENANT_GUARD]: permission ?? {} });
  };
}

export type TenantGuard = ReturnType<typeof createTenantGuard>;
