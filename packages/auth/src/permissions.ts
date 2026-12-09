import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/organization/access";

/**
 * Roles and permissions, shared by the API (enforcement) and the web app (hiding UI).
 *   owner         everything, including deleting the organization
 *   admin         everything except deleting the organization
 *   agent_viewer  read leads and conversations; cannot change settings or reply
 */
export const statements = {
  ...defaultStatements,
  lead: ["read", "write", "export", "erase"],
  conversation: ["read", "reply", "takeover"],
  settings: ["read", "write"],
  admin: ["read", "replay"],
} as const;

export const ac = createAccessControl(statements);

const full = {
  lead: ["read", "write", "export", "erase"],
  conversation: ["read", "reply", "takeover"],
  settings: ["read", "write"],
  admin: ["read", "replay"],
  member: ["create", "update", "delete"],
  invitation: ["create", "cancel"],
  team: ["create", "update", "delete"],
  ac: ["create", "read", "update", "delete"],
} as const;

export const roles = {
  owner: ac.newRole({ ...full, organization: ["update", "delete"] }),
  admin: ac.newRole({ ...full, organization: ["update"] }),
  agent_viewer: ac.newRole({ lead: ["read"], conversation: ["read"], settings: ["read"] }),
};

export type Permission = { [K in keyof typeof statements]?: Array<(typeof statements)[K][number]> };

/** Pure check used by API route guards (no database call). */
export function roleHas(role: string, permission: Permission): boolean {
  const r = roles[role as keyof typeof roles];
  if (!r) return false;
  return r.authorize(permission as never).success;
}
