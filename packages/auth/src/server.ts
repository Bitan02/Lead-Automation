import type { Database } from "@repo/db";
import { asc, eq, schema } from "@repo/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink, organization } from "better-auth/plugins";
import { ac, roles } from "./permissions";

export interface AuthEmail {
  to: string;
  subject: string;
  text: string;
}

export interface CreateAuthOptions {
  db: Database;
  secret: string;
  /** Public origin the browser uses (the web app; it proxies /api/auth to the API). */
  baseURL: string;
  trustedOrigins: string[];
  sendEmail: (email: AuthEmail) => Promise<void>;
  google?: { clientId: string; clientSecret: string };
  production: boolean;
}

export function createAuth(opts: CreateAuthOptions) {
  return betterAuth({
    appName: "Lead Automation",
    baseURL: opts.baseURL,
    basePath: "/api/auth",
    secret: opts.secret,
    trustedOrigins: opts.trustedOrigins,
    database: drizzleAdapter(opts.db.authDb, {
      provider: "pg",
      schema: {
        user: schema.users,
        session: schema.sessions,
        account: schema.accounts,
        verification: schema.verifications,
        organization: schema.organizations,
        member: schema.memberships,
        invitation: schema.invitations,
      },
    }),
    // Postgres generates UUIDv7 ids (column default), matching the rest of the schema.
    advanced: {
      database: { generateId: false },
      useSecureCookies: opts.production,
      defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure: opts.production },
    },
    emailAndPassword: { enabled: true, minPasswordLength: 10, autoSignIn: true },
    databaseHooks: {
      session: {
        create: {
          // New sessions open the user's oldest organization, so single-org users skip the picker.
          async before(session) {
            const [m] = await opts.db.withSystem((tx) =>
              tx
                .select({ orgId: schema.memberships.organizationId })
                .from(schema.memberships)
                .where(eq(schema.memberships.userId, session.userId))
                .orderBy(asc(schema.memberships.createdAt))
                .limit(1),
            );
            return { data: { ...session, activeOrganizationId: m?.orgId ?? null } };
          },
        },
      },
    },
    socialProviders: opts.google ? { google: opts.google } : {},
    // Our own rate limiter (Redis-backed, @fastify/rate-limit) covers /api/auth.
    rateLimit: { enabled: false },
    plugins: [
      organization({
        ac,
        roles,
        creatorRole: "owner",
        async sendInvitationEmail(data) {
          await opts.sendEmail({
            to: data.email,
            subject: `You're invited to ${data.organization.name}`,
            text: `${data.inviter.user.name} invited you to join ${data.organization.name} as ${data.role}.\n\nAccept: ${opts.baseURL}/accept-invite/${data.id}`,
          });
        },
      }),
      magicLink({
        async sendMagicLink({ email, url }) {
          await opts.sendEmail({
            to: email,
            subject: "Your sign-in link",
            text: `Sign in: ${url}\n\nThis link expires in 5 minutes.`,
          });
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
