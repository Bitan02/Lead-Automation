import { and, eq, schema as s, type Database, type TenantTx } from "@repo/db";
import {
  exchangeGoogleCode,
  googleAuthUrl,
  revokeGoogleToken,
  type Fetch,
  type GoogleOAuthClient,
} from "@repo/integrations";
import { decryptSecret, encryptSecret, type KeyRing } from "@repo/shared/crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { newNonce, OAUTH_STATE_TTL_MS, readCookie, signState, verifyState } from "../oauth-state";
import { HttpError, notFound } from "../plugins/errors";
import type { TenantGuard } from "../plugins/tenant";

export interface IntegrationDeps {
  db: Database;
  keyRing: KeyRing;
  requireTenant: TenantGuard;
  /** Where the browser lives; OAuth callbacks go through its /v1 proxy so session cookies apply. */
  webOrigin: string;
  /** HMAC key for OAuth state (BETTER_AUTH_SECRET). */
  stateSecret: string;
  google?: GoogleOAuthClient;
  fetch?: Fetch;
}

const GOOGLE_COOKIE = "gcal_oauth";
const GOOGLE_PATH = "/v1/integrations/google";

/** Only non-secret fields ever leave the API. */
const Integration = z.object({
  id: z.uuid(),
  kind: z.enum(["calendar", "crm", "messaging", "email"]),
  provider: z.string(),
  status: z.enum(["connected", "error", "disconnected"]),
  accountEmail: z.string().nullable(),
  calendarId: z.string().nullable(),
  eventTypeId: z.number().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

function view(r: typeof s.integrations.$inferSelect): z.infer<typeof Integration> {
  const c = r.config;
  return {
    id: r.id,
    kind: r.kind,
    provider: r.provider,
    status: r.status,
    accountEmail: typeof c.accountEmail === "string" ? c.accountEmail : null,
    calendarId: typeof c.calendarId === "string" ? c.calendarId : null,
    eventTypeId: typeof c.eventTypeId === "number" ? c.eventTypeId : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/**
 * Replaces the tenant's calendar connection, keeping the same row (booking rules point at it).
 * Secrets are encrypted bound to the row id.
 */
export async function saveCalendarIntegration(
  tx: TenantTx,
  keyRing: KeyRing,
  a: { orgId: string; provider: "google" | "calcom"; config: Record<string, unknown>; secret: unknown },
) {
  const [existing] = await tx
    .select()
    .from(s.integrations)
    .where(eq(s.integrations.kind, "calendar"))
    .orderBy(s.integrations.createdAt)
    .limit(1);
  const [row] = existing
    ? [existing]
    : await tx
        .insert(s.integrations)
        .values({ organizationId: a.orgId, kind: "calendar", provider: a.provider, status: "disconnected" })
        .returning();
  const enc = encryptSecret(keyRing, JSON.stringify(a.secret), `integration:${row!.id}`);
  const [saved] = await tx
    .update(s.integrations)
    .set({
      provider: a.provider,
      status: "connected",
      // Our key for the calendar: stable per connected calendar, part of the no-overlap constraint.
      config: {
        ...a.config,
        calendarKey: `${a.provider}:${row!.id}:${String(a.config.calendarId ?? a.config.eventTypeId ?? "default")}`,
      },
      secretCiphertext: enc.ciphertext,
      dekCiphertext: enc.wrappedDek,
      keyVersion: enc.keyVersion,
      updatedAt: new Date(),
    })
    .where(eq(s.integrations.id, row!.id))
    .returning();
  return { saved: saved!, previous: existing };
}

export const integrationRoutes =
  (deps: IntegrationDeps): FastifyPluginAsyncZod =>
  async (app) => {
    const redirectUri = `${deps.webOrigin}${GOOGLE_PATH}/callback`;
    const back = (q: Record<string, string>) =>
      `${deps.webOrigin}/settings/integrations?${new URLSearchParams(q)}`;

    app.get(
      "/v1/integrations",
      {
        preHandler: deps.requireTenant({ settings: ["read"] }),
        schema: {
          tags: ["integrations"],
          summary: "Connected providers (no secrets)",
          response: { 200: z.object({ items: z.array(Integration) }) },
        },
      },
      async (req) => {
        const rows = await deps.db.withTenant(req.tenant!.orgId, (tx) =>
          tx.select().from(s.integrations).orderBy(s.integrations.createdAt),
        );
        return { items: rows.map(view) };
      },
    );

    app.get(
      `${GOOGLE_PATH}/connect`,
      {
        preHandler: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["integrations"],
          summary: "Start connecting Google Calendar (browser redirect to Google)",
        },
      },
      async (req, reply) => {
        if (!deps.google)
          throw new HttpError(
            503,
            "not_configured",
            "Google is not configured on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)",
          );
        const nonce = newNonce();
        const state = signState(deps.stateSecret, {
          orgId: req.tenant!.orgId,
          userId: req.tenant!.userId,
          nonce,
          exp: Date.now() + OAUTH_STATE_TTL_MS,
        });
        const secure = deps.webOrigin.startsWith("https://") ? "; Secure" : "";
        reply.header(
          "set-cookie",
          `${GOOGLE_COOKIE}=${nonce}; Path=${GOOGLE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${OAUTH_STATE_TTL_MS / 1000}${secure}`,
        );
        return reply.redirect(googleAuthUrl(deps.google, { redirectUri, state }), 302);
      },
    );

    app.get(
      `${GOOGLE_PATH}/callback`,
      {
        preHandler: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["integrations"],
          summary: "OAuth callback from Google",
          querystring: z.object({
            code: z.string().optional(),
            state: z.string().optional(),
            error: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        reply.header(
          "set-cookie",
          `${GOOGLE_COOKIE}=; Path=${GOOGLE_PATH}; HttpOnly; SameSite=Lax; Max-Age=0`,
        );
        if (!deps.google)
          throw new HttpError(503, "not_configured", "Google is not configured on this server");
        if (req.query.error) return reply.redirect(back({ calendar: "error", reason: req.query.error }), 302);
        const st = req.query.state ? verifyState(deps.stateSecret, req.query.state) : null;
        const cookieNonce = readCookie(req.headers.cookie, GOOGLE_COOKIE);
        if (
          !st ||
          !cookieNonce ||
          st.nonce !== cookieNonce ||
          st.orgId !== req.tenant!.orgId ||
          st.userId !== req.tenant!.userId
        ) {
          throw new HttpError(
            400,
            "invalid_state",
            "This connection link expired or was started elsewhere. Start again from Settings.",
          );
        }
        if (!req.query.code)
          throw new HttpError(400, "missing_code", "Google did not return an authorization code");

        const t = await exchangeGoogleCode(deps.google, { code: req.query.code, redirectUri }, deps.fetch);
        const { saved, previous } = await deps.db.withTenant(req.tenant!.orgId, (tx) =>
          saveCalendarIntegration(tx, deps.keyRing, {
            orgId: req.tenant!.orgId,
            provider: "google",
            config: {
              calendarId: "primary",
              accountEmail: t.email ?? null,
              scopes: t.scopes,
              connectedBy: req.tenant!.userId,
            },
            secret: { refreshToken: t.refreshToken },
          }),
        );
        req.log.info({ integrationId: saved.id }, "google calendar connected");
        // Replacing an earlier Google connection: revoke its token so it doesn't linger.
        if (
          previous?.provider === "google" &&
          previous.secretCiphertext &&
          previous.dekCiphertext &&
          previous.keyVersion !== null
        ) {
          try {
            const old = JSON.parse(
              decryptSecret(
                deps.keyRing,
                {
                  ciphertext: previous.secretCiphertext,
                  wrappedDek: previous.dekCiphertext,
                  keyVersion: previous.keyVersion,
                },
                `integration:${previous.id}`,
              ),
            ) as { refreshToken?: string };
            if (old.refreshToken && old.refreshToken !== t.refreshToken)
              await revokeGoogleToken(old.refreshToken, deps.fetch);
          } catch (err) {
            req.log.warn({ err }, "could not revoke the previous Google token");
          }
        }
        return reply.redirect(back({ calendar: "connected" }), 302);
      },
    );

    app.delete(
      "/v1/integrations/:id",
      {
        preHandler: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["integrations"],
          summary: "Disconnect a provider and delete its credentials",
          params: z.object({ id: z.uuid() }),
          response: { 200: Integration },
        },
      },
      async (req) => {
        const orgId = req.tenant!.orgId;
        const row = await deps.db.withTenant(orgId, async (tx) => {
          const [r] = await tx
            .select()
            .from(s.integrations)
            .where(and(eq(s.integrations.id, req.params.id)));
          if (!r) throw notFound("Integration");
          return r;
        });
        if (
          row.provider === "google" &&
          row.secretCiphertext &&
          row.dekCiphertext &&
          row.keyVersion !== null
        ) {
          try {
            const secret = JSON.parse(
              decryptSecret(
                deps.keyRing,
                {
                  ciphertext: row.secretCiphertext,
                  wrappedDek: row.dekCiphertext,
                  keyVersion: row.keyVersion,
                },
                `integration:${row.id}`,
              ),
            ) as { refreshToken?: string };
            if (secret.refreshToken) await revokeGoogleToken(secret.refreshToken, deps.fetch);
          } catch (err) {
            req.log.warn({ err }, "could not revoke the Google token; deleting it anyway");
          }
        }
        const [updated] = await deps.db.withTenant(orgId, (tx) =>
          tx
            .update(s.integrations)
            .set({
              status: "disconnected",
              secretCiphertext: null,
              dekCiphertext: null,
              keyVersion: null,
              updatedAt: new Date(),
            })
            .where(eq(s.integrations.id, row.id))
            .returning(),
        );
        return view(updated!);
      },
    );
  };
