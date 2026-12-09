import { and, eq, schema as s, type Database, type TenantTx } from "@repo/db";
import {
  calcomCreateWebhook,
  calcomDeleteWebhook,
  calcomEventTypes,
  calcomMe,
  exchangeGoogleCode,
  FatalError,
  googleAuthUrl,
  HubspotAuthError,
  hubspotAccount,
  hubspotDealPipelines,
  hubspotEnsureIdProperty,
  hubspotOwners,
  mapStages,
  revokeGoogleToken,
  type Fetch,
  type GoogleOAuthClient,
} from "@repo/integrations";
import { randomBytes } from "node:crypto";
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
  /** Public base URL of this API, for provider webhooks (Cal.com). */
  publicApiUrl: string;
  /** Test hook: Cal.com API base. */
  calcomBaseUrl?: string;
  /** Test hook: HubSpot API base. */
  hubspotBaseUrl?: string;
}

type IntegrationRow = typeof s.integrations.$inferSelect;

export function readIntegrationSecret<T>(keyRing: KeyRing, row: IntegrationRow): T | null {
  if (!row.secretCiphertext || !row.dekCiphertext || row.keyVersion === null) return null;
  return JSON.parse(
    decryptSecret(
      keyRing,
      { ciphertext: row.secretCiphertext, wrappedDek: row.dekCiphertext, keyVersion: row.keyVersion },
      `integration:${row.id}`,
    ),
  ) as T;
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
  /** CRM: HubSpot account (portal) id and the pipeline deals go into. */
  portalId: z.number().nullable(),
  pipelineId: z.string().nullable(),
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
    portalId: typeof c.portalId === "number" ? c.portalId : null,
    pipelineId: typeof c.pipelineId === "string" ? c.pipelineId : null,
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
  const existing = await ensureCalendarRow(tx, a.orgId);
  const row = existing;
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

/** The tenant's calendar connection row (one per tenant), created disconnected if missing. */
export async function ensureCalendarRow(tx: TenantTx, orgId: string): Promise<IntegrationRow> {
  const [existing] = await tx
    .select()
    .from(s.integrations)
    .where(eq(s.integrations.kind, "calendar"))
    .orderBy(s.integrations.createdAt)
    .limit(1);
  if (existing) return existing;
  const [row] = await tx
    .insert(s.integrations)
    .values({ organizationId: orgId, kind: "calendar", provider: "mock", status: "disconnected" })
    .returning();
  return row!;
}

export const integrationRoutes =
  (deps: IntegrationDeps): FastifyPluginAsyncZod =>
  async (app) => {
    const redirectUri = `${deps.webOrigin}${GOOGLE_PATH}/callback`;
    const calcomOpts = (apiKey: string) => ({ apiKey, fetch: deps.fetch, baseUrl: deps.calcomBaseUrl });

    /** Revoke a Google token / remove our Cal.com webhook. Best effort: credentials are deleted anyway. */
    async function release(
      row: IntegrationRow,
      log: { warn: (o: object, m: string) => void },
      keepToken?: string,
    ) {
      try {
        if (row.provider === "google") {
          const sec = readIntegrationSecret<{ refreshToken?: string }>(deps.keyRing, row);
          if (sec?.refreshToken && sec.refreshToken !== keepToken)
            await revokeGoogleToken(sec.refreshToken, deps.fetch);
        } else if (row.provider === "calcom") {
          const sec = readIntegrationSecret<{ apiKey?: string; webhookId?: number }>(deps.keyRing, row);
          if (sec?.apiKey && sec.webhookId) await calcomDeleteWebhook(calcomOpts(sec.apiKey), sec.webhookId);
        }
      } catch (err) {
        log.warn({ err, integrationId: row.id }, "could not release provider credentials");
      }
    }

    app.post(
      "/v1/integrations/calcom",
      {
        preValidation: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["integrations"],
          summary: "Connect Cal.com with an API key; the agent books into one event type",
          body: z.object({
            apiKey: z.string().min(10).max(200),
            eventTypeId: z.number().int().positive().optional(),
          }),
          response: { 200: Integration },
        },
      },
      async (req) => {
        const orgId = req.tenant!.orgId;
        const o = calcomOpts(req.body.apiKey);
        let me: Awaited<ReturnType<typeof calcomMe>>;
        try {
          me = await calcomMe(o);
        } catch (err) {
          if (err instanceof FatalError)
            throw new HttpError(422, "invalid_api_key", "Cal.com rejected this API key");
          throw err;
        }
        const types = me.username ? await calcomEventTypes(o, me.username) : [];
        let eventTypeId = req.body.eventTypeId;
        if (!eventTypeId) {
          if (types.length !== 1)
            throw new HttpError(
              422,
              "choose_event_type",
              types.length
                ? `Choose an event type: ${types.map((x) => `${x.id} (${x.title})`).join(", ")}`
                : "This Cal.com account has no event types; create one first",
            );
          eventTypeId = types[0]!.id;
        } else if (types.length && !types.some((x) => x.id === eventTypeId)) {
          throw new HttpError(422, "unknown_event_type", "That event type is not on this Cal.com account");
        }

        // The row id is part of the webhook URL, so make sure the row exists first.
        const before = await deps.db.withTenant(orgId, (tx) => ensureCalendarRow(tx, orgId));
        const webhookSecret = randomBytes(32).toString("base64url");
        const { webhookId } = await calcomCreateWebhook(o, {
          subscriberUrl: `${deps.publicApiUrl}/webhooks/calcom/${before.id}`,
          secret: webhookSecret,
        });
        const { saved } = await deps.db.withTenant(orgId, (tx) =>
          saveCalendarIntegration(tx, deps.keyRing, {
            orgId,
            provider: "calcom",
            config: { eventTypeId, accountEmail: me.email, connectedBy: req.tenant!.userId },
            secret: { apiKey: req.body.apiKey, webhookSecret, webhookId },
          }),
        );
        if (before.status === "connected") await release(before, req.log);
        req.log.info({ integrationId: saved.id }, "cal.com connected");
        return view(saved);
      },
    );

    app.post(
      "/v1/integrations/hubspot",
      {
        preValidation: deps.requireTenant({ settings: ["write"] }),
        schema: {
          tags: ["integrations"],
          summary: "Connect HubSpot with a service key; leads sync as contacts, deals, meetings and notes",
          body: z.object({
            serviceKey: z.string().min(10).max(500),
            /** Deal pipeline; defaults to HubSpot's "default" pipeline, or the only one. */
            pipelineId: z.string().max(100).optional(),
            /** Owner for meetings; defaults to the HubSpot user with the connecting user's email. */
            ownerId: z.string().max(50).optional(),
          }),
          response: { 200: Integration },
        },
      },
      async (req) => {
        const orgId = req.tenant!.orgId;
        const o = { token: req.body.serviceKey, fetch: deps.fetch, baseUrl: deps.hubspotBaseUrl };
        let account: Awaited<ReturnType<typeof hubspotAccount>>;
        try {
          account = await hubspotAccount(o);
        } catch (err) {
          if (err instanceof FatalError)
            throw new HttpError(
              422,
              "invalid_service_key",
              err instanceof HubspotAuthError ? err.message : "HubSpot rejected this service key",
            );
          throw err;
        }
        const scoped = async <T>(fn: () => Promise<T>) => {
          try {
            return await fn();
          } catch (err) {
            if (err instanceof HubspotAuthError) throw new HttpError(422, "missing_scope", err.message);
            throw err;
          }
        };

        const pipelines = await scoped(() => hubspotDealPipelines(o));
        const pipeline = req.body.pipelineId
          ? pipelines.find((p) => p.id === req.body.pipelineId)
          : (pipelines.find((p) => p.id === "default") ??
            (pipelines.length === 1 ? pipelines[0] : undefined));
        if (!pipeline)
          throw new HttpError(
            422,
            "choose_pipeline",
            pipelines.length
              ? `Choose a deal pipeline: ${pipelines.map((p) => `${p.id} (${p.label})`).join(", ")}`
              : "This HubSpot account has no deal pipelines",
          );
        const stageIds = mapStages(pipeline.stages);
        if (!stageIds)
          throw new HttpError(
            422,
            "pipeline_stages",
            "That pipeline needs at least one open and one closed-lost stage",
          );

        const owners = await scoped(() => hubspotOwners(o));
        const [me] = await deps.db.withSystem((tx) =>
          tx.select({ email: s.users.email }).from(s.users).where(eq(s.users.id, req.tenant!.userId)),
        );
        const owner = req.body.ownerId
          ? owners.find((x) => x.id === req.body.ownerId)
          : (owners.find((x) => x.email?.toLowerCase() === me?.email.toLowerCase()) ?? owners[0]);
        if (req.body.ownerId && !owner)
          throw new HttpError(422, "unknown_owner", "That owner is not on this HubSpot account");

        await scoped(() => hubspotEnsureIdProperty(o));

        const saved = await deps.db.withTenant(orgId, async (tx) => {
          let [row] = await tx
            .select()
            .from(s.integrations)
            .where(eq(s.integrations.kind, "crm"))
            .orderBy(s.integrations.createdAt)
            .limit(1);
          if (!row)
            [row] = await tx
              .insert(s.integrations)
              .values({ organizationId: orgId, kind: "crm", provider: "hubspot", status: "disconnected" })
              .returning();
          const enc = encryptSecret(
            deps.keyRing,
            JSON.stringify({ serviceKey: req.body.serviceKey }),
            `integration:${row!.id}`,
          );
          const [r] = await tx
            .update(s.integrations)
            .set({
              provider: "hubspot",
              status: "connected",
              config: {
                portalId: account.portalId,
                pipelineId: pipeline.id,
                stageIds,
                ownerId: owner?.id,
                accountEmail: owner?.email ?? null,
                connectedBy: req.tenant!.userId,
              },
              secretCiphertext: enc.ciphertext,
              dekCiphertext: enc.wrappedDek,
              keyVersion: enc.keyVersion,
              updatedAt: new Date(),
            })
            .where(eq(s.integrations.id, row!.id))
            .returning();
          return r!;
        });
        req.log.info({ integrationId: saved.id, portalId: account.portalId }, "hubspot connected");
        return view(saved);
      },
    );

    const back = (q: Record<string, string>) =>
      `${deps.webOrigin}/settings/integrations?${new URLSearchParams(q)}`;

    app.get(
      "/v1/integrations",
      {
        preValidation: deps.requireTenant({ settings: ["read"] }),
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
        preValidation: deps.requireTenant({ settings: ["write"] }),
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
        preValidation: deps.requireTenant({ settings: ["write"] }),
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
        // Replacing an earlier connection: release its credentials so they don't linger.
        if (previous?.status === "connected") await release(previous, req.log, t.refreshToken);
        return reply.redirect(back({ calendar: "connected" }), 302);
      },
    );

    app.delete(
      "/v1/integrations/:id",
      {
        preValidation: deps.requireTenant({ settings: ["write"] }),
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
        await release(row, req.log);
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
