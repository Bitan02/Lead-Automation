import { sql } from "drizzle-orm";
import { boolean, index, integer, pgPolicy, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, pk, tenantPolicies, tstz, updatedAt } from "./_helpers";

/*
 * Tables owned by Better Auth (core + organization plugin), mapped to our names.
 * Better Auth itself connects as `app_system`. `app_user` gets read access to its own
 * organization, its members and their user profiles; sessions/accounts/verifications are
 * not reachable from tenant code at all.
 */

export const users = pgTable(
  "users",
  {
    id: pk(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_email_uq").on(sql`lower(${t.email})`),
    pgPolicy("users_member_read", {
      for: "select",
      to: "app_user",
      using: sql`exists (select 1 from memberships m where m.user_id = ${t.id} and m.organization_id = current_org_id())`,
    }),
    pgPolicy("users_system_access", { for: "all", to: "app_system", using: sql`true`, withCheck: sql`true` }),
  ],
);

export const organizations = pgTable(
  "organizations",
  {
    id: pk(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    logo: text("logo"),
    metadata: text("metadata"),
    /** IANA zone used for working hours and analytics, e.g. America/Chicago. */
    timezone: text("timezone").notNull().default("America/New_York"),
    monthlyLlmBudgetCents: integer("monthly_llm_budget_cents").notNull().default(2000),
    /** Set when the owner finishes the onboarding wizard. */
    onboardedAt: tstz("onboarded_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("organizations_slug_uq").on(t.slug), ...tenantPolicies(t.id, "organizations")],
);

export const memberships = pgTable(
  "memberships",
  {
    id: pk(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** owner | admin | agent_viewer */
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("memberships_org_user_uq").on(t.organizationId, t.userId),
    index("memberships_user_idx").on(t.userId),
    ...tenantPolicies(t.organizationId, "memberships"),
  ],
);

export const invitations = pgTable(
  "invitations",
  {
    id: pk(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull(),
    status: text("status").notNull().default("pending"),
    teamId: text("team_id"),
    inviterId: uuid("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: tstz("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("invitations_org_idx").on(t.organizationId),
    ...tenantPolicies(t.organizationId, "invitations"),
  ],
);

const systemOnly = (name: string) => [
  pgPolicy(`${name}_system_access`, { for: "all", to: "app_system", using: sql`true`, withCheck: sql`true` }),
];

export const sessions = pgTable(
  "sessions",
  {
    id: pk(),
    expiresAt: tstz("expires_at").notNull(),
    token: text("token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    activeOrganizationId: uuid("active_organization_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("sessions_token_uq").on(t.token),
    index("sessions_user_idx").on(t.userId),
    ...systemOnly("sessions"),
  ],
);

export const accounts = pgTable(
  "accounts",
  {
    id: pk(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: tstz("access_token_expires_at"),
    refreshTokenExpiresAt: tstz("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("accounts_user_idx").on(t.userId), ...systemOnly("accounts")],
);

export const verifications = pgTable(
  "verifications",
  {
    id: pk(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier), ...systemOnly("verifications")],
);
