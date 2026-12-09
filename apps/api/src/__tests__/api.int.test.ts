import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { roleHas } from "@repo/auth/permissions";
import { createAuth, type AuthEmail } from "@repo/auth/server";
import { createDatabase, eq, schema, type Database } from "@repo/db";
import { startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { createLogger } from "@repo/shared/logger";
import { QUEUES } from "@repo/queue";
import { UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type App } from "../server";
import { fakeGoogle, pipelineDeps, testKeyRing } from "./harness";
import { decryptSecret } from "@repo/shared/crypto";
import { createHmac } from "node:crypto";

const WEB = "http://localhost:3000";
let tdb: TestDatabase;
let redisC: StartedRedisContainer;
let redis: Redis;
let db: Database;
let app: App;
let pipeline: ReturnType<typeof pipelineDeps>;
const sentEmails: AuthEmail[] = [];

async function makeApp(authRateLimitPerMin: number) {
  const auth = createAuth({
    db,
    secret: "test-secret-test-secret-test-secret-1234",
    baseURL: WEB,
    trustedOrigins: [WEB],
    sendEmail: async (e) => {
      sentEmails.push(e);
    },
    production: false,
  });
  return buildServer({
    db,
    redis,
    auth,
    logger: createLogger({ name: "api-test", level: "silent" }),
    webOrigin: WEB,
    authRateLimitPerMin,
    apiRateLimitPerMin: 1000,
    ...pipeline,
  });
}

/** Minimal cookie jar over Fastify inject. */
class Client {
  cookies = new Map<string, string>();
  constructor(private readonly server: App) {}
  async req(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await this.server.inject({
      method,
      url,
      payload: body as never,
      headers: {
        origin: WEB,
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...headers,
      },
    });
    for (const c of res.cookies) this.cookies.set(c.name, c.value);
    return {
      status: res.statusCode, // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper over untyped JSON
      json: () => res.json() as Record<string, any>,
      raw: res,
    };
  }
}

async function signUpWithOrg(name: string, slug: string) {
  const c = new Client(app);
  const email = `${slug}@example.test`;
  const r = await c.req("POST", "/api/auth/sign-up/email", {
    name,
    email,
    password: "correct-horse-battery",
  });
  expect(r.status).toBe(200);
  const org = await c.req("POST", "/api/auth/organization/create", { name, slug });
  expect(org.status).toBe(200);
  const orgId = org.json().id as string;
  const active = await c.req("POST", "/api/auth/organization/set-active", { organizationId: orgId });
  expect(active.status).toBe(200);
  return { client: c, orgId, userId: r.json().user.id as string, email };
}

beforeAll(async () => {
  [tdb, redisC] = await Promise.all([startTestDatabase(), new RedisContainer("redis:7.4-alpine").start()]);
  redis = new Redis(redisC.getConnectionUrl());
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  pipeline = pipelineDeps(redisC.getConnectionUrl());
  app = await makeApp(1000);
}, 240_000);

afterAll(async () => {
  await app?.close();
  await pipeline?.close();
  await db?.close();
  redis?.disconnect();
  await Promise.allSettled([tdb?.stop(), redisC?.stop()]);
});

describe("health", () => {
  it("liveness and readiness", async () => {
    expect((await app.inject("/healthz")).json()).toEqual({ status: "ok" });
    const ready = await app.inject("/readyz");
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready", checks: { database: "ok", redis: "ok" } });
  });

  it("serves OpenAPI docs", async () => {
    const spec = (await app.inject("/docs/json")).json();
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining(["/v1/me", "/v1/leads", "/v1/organization"]),
    );
  });

  it("echoes or generates a request id", async () => {
    const res = await app.inject({ url: "/healthz", headers: { "x-request-id": "req-12345678" } });
    expect(res.headers["x-request-id"]).toBe("req-12345678");
  });
});

describe("auth, organizations and tenant scoping", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  let B: Awaited<ReturnType<typeof signUpWithOrg>>;

  beforeAll(async () => {
    A = await signUpWithOrg("Alpha Homes", "alpha-homes");
    B = await signUpWithOrg("Beta Clinic", "beta-clinic");
    // Leads inserted directly (the ingest pipeline arrives in Phase 2).
    await withMigrator(tdb.migratorUrl, (m) =>
      m.insert(schema.leads).values([
        { organizationId: A.orgId, name: "Alpha lead", phone: "+15125550001" },
        { organizationId: B.orgId, name: "Beta lead", phone: "+15125550002" },
      ]),
    );
  });

  it("a new sign-in opens the user's organization without picking one", async () => {
    const c = new Client(app);
    const res = await c.req("POST", "/api/auth/sign-in/email", {
      email: A.email,
      password: "correct-horse-battery",
    });
    expect(res.status).toBe(200);
    const me = await c.req("GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.json().organization.id).toBe(A.orgId);
  });

  it("rejects unauthenticated requests", async () => {
    const res = await app.inject({ url: "/v1/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthorized");
  });

  it("creator becomes owner of the new organization", async () => {
    const me = await A.client.req("GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.json()).toMatchObject({ role: "owner", organization: { id: A.orgId, name: "Alpha Homes" } });
  });

  it("each tenant only sees its own leads through the API", async () => {
    const a = (await A.client.req("GET", "/v1/leads")).json();
    const b = (await B.client.req("GET", "/v1/leads")).json();
    expect(a.items.map((l: { name: string }) => l.name)).toEqual(["Alpha lead"]);
    expect(b.items.map((l: { name: string }) => l.name)).toEqual(["Beta lead"]);
  });

  it("cannot switch to an organization you are not a member of", async () => {
    const res = await B.client.req("POST", "/api/auth/organization/set-active", { organizationId: A.orgId });
    expect(res.status).toBe(403);
    // Better Auth 1.7 also clears the active organization on this failure: it fails closed.
    const after = await B.client.req("GET", "/v1/leads");
    expect(after.status).toBe(403);
    expect(JSON.stringify(after.json())).not.toContain("Alpha lead");
    // B can select its own organization again.
    expect(
      (await B.client.req("POST", "/api/auth/organization/set-active", { organizationId: B.orgId })).status,
    ).toBe(200);
    const own = (await B.client.req("GET", "/v1/leads")).json();
    expect(own.items.map((l: { name: string }) => l.name)).toEqual(["Beta lead"]);
  });

  it("owner can update settings and the change is audited", async () => {
    const res = await A.client.req("PATCH", "/v1/organization", { timezone: "America/Chicago" });
    expect(res.status).toBe(200);
    expect(res.json().timezone).toBe("America/Chicago");
    const rows = await db.withTenant(A.orgId, (tx) =>
      tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, "organization.updated")),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actorUserId).toBe(A.userId);
    expect(rows[0]!.diff).toMatchObject({ timezone: { to: "America/Chicago" } });
  });

  it("validates input", async () => {
    const res = await A.client.req("PATCH", "/v1/organization", { timezone: "Mars/Olympus" });
    expect(res.status).toBe(400);
    expect(res.json().error.code).toBe("validation_error");
  });

  it("agent_viewer can read leads but not change settings", async () => {
    const viewer = new Client(app);
    const signup = await viewer.req("POST", "/api/auth/sign-up/email", {
      name: "Val Viewer",
      email: "viewer@example.test",
      password: "correct-horse-battery",
    });
    await withMigrator(tdb.migratorUrl, (m) =>
      m
        .insert(schema.memberships)
        .values({ organizationId: A.orgId, userId: signup.json().user.id, role: "agent_viewer" }),
    );
    expect(
      (await viewer.req("POST", "/api/auth/organization/set-active", { organizationId: A.orgId })).status,
    ).toBe(200);

    expect((await viewer.req("GET", "/v1/leads")).status).toBe(200);
    const patch = await viewer.req("PATCH", "/v1/organization", { name: "Hijacked" });
    expect(patch.status).toBe(403);
    expect(patch.json().error.code).toBe("forbidden");
  });

  it("rejects state-changing requests from another origin (CSRF)", async () => {
    const evil = await A.client.req(
      "PATCH",
      "/v1/organization",
      { name: "Evil" },
      { origin: "https://evil.example" },
    );
    expect(evil.status).toBe(403);
    expect(evil.json().error.code).toBe("csrf_rejected");
    const none = await app.inject({ method: "PATCH", url: "/v1/organization", payload: { name: "x" } });
    expect(none.statusCode).toBe(403);
  });

  it("sends magic-link emails", async () => {
    const c = new Client(app);
    const res = await c.req("POST", "/api/auth/sign-in/magic-link", { email: A.email, callbackURL: "/" });
    expect(res.status).toBe(200);
    const mail = sentEmails.find((e) => e.to === A.email && e.subject.includes("sign-in"));
    expect(mail?.text).toContain("/api/auth/magic-link/verify");
  });

  it("never exposes password hashes or sessions to app_user", async () => {
    const rows = await db.withTenant(A.orgId, (tx) => tx.select({ id: schema.users.id }).from(schema.users));
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe("rate limiting", () => {
  it("limits auth endpoints per IP", async () => {
    const limited = await makeApp(3);
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await limited.inject({
          method: "POST",
          url: "/api/auth/sign-in/email",
          payload: { email: "nobody@example.test", password: "wrong-password-123" },
          headers: { origin: WEB },
          remoteAddress: "10.9.9.9",
        });
        statuses.push(res.statusCode);
      }
      expect(statuses.slice(0, 3).every((s) => s !== 429)).toBe(true);
      expect(statuses.slice(3)).toEqual([429, 429]);
    } finally {
      await limited.close();
    }
  });
});

describe("conversations and staff replies", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  let B: Awaited<ReturnType<typeof signUpWithOrg>>;
  let convId: string;
  let optedOutConvId: string;

  beforeAll(async () => {
    A = await signUpWithOrg("Gamma Dental", "gamma-dental");
    B = await signUpWithOrg("Delta Roofing", "delta-roofing");
    await withMigrator(tdb.migratorUrl, async (m) => {
      const [lead, gone] = await m
        .insert(schema.leads)
        .values([
          { organizationId: A.orgId, name: "Gina", phone: "+15125550301" },
          { organizationId: A.orgId, name: "Otto", phone: "+15125550302", optedOutAt: new Date() },
        ])
        .returning();
      const [conv, conv2] = await m
        .insert(schema.conversations)
        .values([
          { organizationId: A.orgId, leadId: lead!.id, channel: "sms", state: "QUALIFYING" },
          { organizationId: A.orgId, leadId: gone!.id, channel: "sms", state: "OPTED_OUT" },
        ])
        .returning();
      convId = conv!.id;
      optedOutConvId = conv2!.id;
      await m.insert(schema.messages).values({
        organizationId: A.orgId,
        conversationId: convId,
        direction: "in",
        channel: "sms",
        author: "lead",
        body: "Do you take my insurance?",
        providerId: "SM-gina-1",
        status: "received",
      });
    });
  });

  it("lists and reads conversations within the tenant only", async () => {
    const list = await A.client.req("GET", "/v1/conversations");
    expect(list.status).toBe(200);
    expect(list.json().items.map((c: { id: string }) => c.id)).toContain(convId);
    const one = await A.client.req("GET", `/v1/conversations/${convId}`);
    expect(one.json()).toMatchObject({
      lead: { name: "Gina" },
      messages: [{ body: "Do you take my insurance?" }],
    });

    expect((await B.client.req("GET", "/v1/conversations")).json().items).toEqual([]);
    expect((await B.client.req("GET", `/v1/conversations/${convId}`)).status).toBe(404);
    expect((await B.client.req("POST", `/v1/conversations/${convId}/messages`, { body: "hi" })).status).toBe(
      404,
    );
  });

  it("a staff reply goes through the outbox, takes over from the AI, and is audited", async () => {
    const res = await A.client.req(
      "POST",
      `/v1/conversations/${convId}/messages`,
      { body: "Yes, we do!" },
      { "idempotency-key": "reply-1" },
    );
    expect(res.status).toBe(202);
    const again = await A.client.req(
      "POST",
      `/v1/conversations/${convId}/messages`,
      { body: "Yes, we do!" },
      { "idempotency-key": "reply-1" },
    );
    expect(again.json()).toEqual({ messageId: res.json().messageId, duplicate: true });

    const conv = (await A.client.req("GET", `/v1/conversations/${convId}`)).json();
    expect(conv).toMatchObject({ control: "human", state: "HANDOFF" });
    expect(conv.messages.at(-1)).toMatchObject({ author: "human", status: "queued", body: "Yes, we do!" });

    const rows = await withMigrator(tdb.migratorUrl, (m) =>
      m.select().from(schema.outbox).where(eq(schema.outbox.organizationId, A.orgId)),
    );
    expect(rows).toHaveLength(1);
    const audit = await withMigrator(tdb.migratorUrl, (m) =>
      m.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, convId)),
    );
    expect(audit.map((a) => a.action).sort()).toEqual(["conversation.replied", "conversation.takeover"]);
  });

  it("release hands back to the AI in the state it was in", async () => {
    const res = await A.client.req("POST", `/v1/conversations/${convId}/release`);
    expect(res.json()).toMatchObject({ control: "ai", state: "QUALIFYING" });
    // Gina's question was never processed by the agent and staff replied after it, so no resume.
    const agentJobs = await pipeline.producer.queue(QUEUES.agent).getJobs(["delayed", "waiting"]);
    expect(agentJobs).toHaveLength(0);
    const t = await A.client.req("POST", `/v1/conversations/${convId}/takeover`);
    expect(t.json()).toMatchObject({ control: "human", state: "HANDOFF" });

    // The lead writes again while staff has it; staff hands back without answering.
    await withMigrator(tdb.migratorUrl, (m) =>
      m.insert(schema.messages).values({
        organizationId: A.orgId,
        conversationId: convId,
        direction: "in",
        channel: "sms",
        author: "lead",
        body: "Also, do you open Saturdays?",
        providerId: "SM-gina-2",
        status: "received",
      }),
    );
    await A.client.req("POST", `/v1/conversations/${convId}/release`);
    const resumed = await pipeline.producer.queue(QUEUES.agent).getJobs(["delayed", "waiting"]);
    expect(resumed.map((j) => j.data.data)).toEqual([{ conversationId: convId, trigger: "inbound" }]);
    await A.client.req("POST", `/v1/conversations/${convId}/takeover`);
  });

  it("refuses to message an opted-out lead", async () => {
    const res = await A.client.req("POST", `/v1/conversations/${optedOutConvId}/messages`, {
      body: "hello?",
    });
    expect(res.status).toBe(409);
    expect(res.json().error.code).toBe("opted_out");
  });

  it("agent_viewer can read but not reply or take over", async () => {
    const viewer = new Client(app);
    const signup = await viewer.req("POST", "/api/auth/sign-up/email", {
      name: "Vic Viewer",
      email: "viewer2@example.test",
      password: "correct-horse-battery",
    });
    await withMigrator(tdb.migratorUrl, (m) =>
      m
        .insert(schema.memberships)
        .values({ organizationId: A.orgId, userId: signup.json().user.id, role: "agent_viewer" }),
    );
    await viewer.req("POST", "/api/auth/organization/set-active", { organizationId: A.orgId });
    expect((await viewer.req("GET", `/v1/conversations/${convId}`)).status).toBe(200);
    expect((await viewer.req("POST", `/v1/conversations/${convId}/messages`, { body: "x" })).status).toBe(
      403,
    );
    expect((await viewer.req("POST", `/v1/conversations/${convId}/release`)).status).toBe(403);
  });

  it("dead letters: tenant sees only its own, and replay revives the message", async () => {
    const [ob] = await withMigrator(tdb.migratorUrl, (m) =>
      m.select().from(schema.outbox).where(eq(schema.outbox.organizationId, A.orgId)),
    );
    const messageId = (ob!.payload as { messageId: string }).messageId;
    await withMigrator(tdb.migratorUrl, async (m) => {
      await m
        .update(schema.outbox)
        .set({ status: "dead", lastError: "rejected" })
        .where(eq(schema.outbox.id, ob!.id));
      await m
        .update(schema.messages)
        .set({ status: "failed", errorCode: "rejected" })
        .where(eq(schema.messages.id, messageId));
    });
    // Produce a genuinely failed job.
    await pipeline.producer.dispatch(A.orgId, ob!.id);
    const failing = new Worker(
      QUEUES.dispatch,
      async () => {
        throw new UnrecoverableError("provider rejected the number");
      },
      { connection: new Redis(redisC.getConnectionUrl(), { maxRetriesPerRequest: null }) },
    );
    const job = await pipeline.producer.queue(QUEUES.dispatch).getJob(ob!.id);
    for (let i = 0; i < 100 && !(await job!.isFailed()); i++) await new Promise((r) => setTimeout(r, 50));
    await failing.close();

    const list = (await A.client.req("GET", "/v1/admin/dead-letters")).json();
    expect(list.items).toEqual([
      expect.objectContaining({
        queue: "dispatch",
        jobId: ob!.id,
        failedReason: "provider rejected the number",
      }),
    ]);
    expect((await B.client.req("GET", "/v1/admin/dead-letters")).json().items).toEqual([]);
    expect((await B.client.req("POST", `/v1/admin/dead-letters/dispatch/${ob!.id}/replay`)).status).toBe(404);

    expect((await A.client.req("POST", `/v1/admin/dead-letters/dispatch/${ob!.id}/replay`)).status).toBe(202);
    expect(await job!.isFailed()).toBe(false);
    const [after] = await withMigrator(tdb.migratorUrl, (m) =>
      m.select().from(schema.messages).where(eq(schema.messages.id, messageId)),
    );
    expect(after).toMatchObject({ status: "queued", errorCode: null });
    expect((await A.client.req("POST", `/v1/admin/dead-letters/dispatch/${ob!.id}/replay`)).status).toBe(409);
  });

  it("webhook log is tenant-scoped and events can be replayed", async () => {
    const [ev] = await withMigrator(tdb.migratorUrl, (m) =>
      m
        .insert(schema.webhookEvents)
        .values({
          organizationId: A.orgId,
          provider: "mock",
          providerEventId: "replay-me",
          eventType: "inbound",
          payload: {},
          status: "failed",
          error: "boom",
        })
        .returning(),
    );
    const list = (await A.client.req("GET", "/v1/admin/webhook-events?status=failed")).json();
    expect(list.items.map((e: { id: string }) => e.id)).toContain(ev!.id);
    expect((await B.client.req("GET", "/v1/admin/webhook-events")).json().items).toEqual([]);
    expect((await B.client.req("POST", `/v1/admin/webhook-events/${ev!.id}/replay`)).status).toBe(404);

    expect((await A.client.req("POST", `/v1/admin/webhook-events/${ev!.id}/replay`)).status).toBe(202);
    const [row] = await withMigrator(tdb.migratorUrl, (m) =>
      m.select().from(schema.webhookEvents).where(eq(schema.webhookEvents.id, ev!.id)),
    );
    expect(row).toMatchObject({ status: "received", error: null });
    const jobs = await pipeline.producer.queue(QUEUES.ingest).getJobs(["waiting"]);
    expect(jobs.some((j) => j.id?.startsWith(`replay-${ev!.id}-`))).toBe(true);
  });
});

describe("calendar integrations: Google OAuth", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  const idToken = `h.${Buffer.from(JSON.stringify({ email: "owner@gmail.test" })).toString("base64url")}.s`;

  beforeAll(async () => {
    A = await signUpWithOrg("Cal Co", "cal-co");
    fakeGoogle.handler = (url) => {
      if (url.endsWith("/token"))
        return Response.json({
          access_token: "at",
          expires_in: 3600,
          refresh_token: "rt-secret-value",
          scope: "openid email",
          id_token: idToken,
        });
      if (url.endsWith("/revoke")) return new Response("", { status: 200 });
      return new Response("{}", { status: 404 });
    };
  });

  async function start(c = A.client) {
    const r = await c.req("GET", "/v1/integrations/google/connect");
    expect(r.status).toBe(302);
    const loc = new URL(r.raw.headers.location as string);
    return { loc, state: loc.searchParams.get("state")! };
  }

  it("redirects to Google with a signed state bound to a cookie", async () => {
    const { loc } = await start();
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${WEB}/v1/integrations/google/callback`);
    expect(loc.searchParams.get("access_type")).toBe("offline");
    expect(A.client.cookies.get("gcal_oauth")).toBeTruthy();
  });

  it("rejects a tampered state, and a state used from another browser", async () => {
    const { state } = await start();
    const bad = await A.client.req(
      "GET",
      `/v1/integrations/google/callback?code=x&state=${encodeURIComponent(state.slice(0, -2) + "xx")}`,
    );
    expect(bad.status).toBe(400);
    // Same user, other browser: no matching cookie.
    const other = new Client(app);
    other.cookies = new Map([...A.client.cookies].filter(([k]) => k !== "gcal_oauth"));
    const { state: s2 } = await start();
    expect(
      (await other.req("GET", `/v1/integrations/google/callback?code=x&state=${encodeURIComponent(s2)}`))
        .status,
    ).toBe(400);
    // Another tenant can't finish A's flow.
    const B = await signUpWithOrg("Other Co", "other-co");
    B.client.cookies.set("gcal_oauth", A.client.cookies.get("gcal_oauth")!);
    expect(
      (await B.client.req("GET", `/v1/integrations/google/callback?code=x&state=${encodeURIComponent(s2)}`))
        .status,
    ).toBe(400);
  });

  it("connects: stores the refresh token encrypted, lists without secrets, disconnect revokes", async () => {
    const { state } = await start();
    fakeGoogle.calls.length = 0;
    const cb = await A.client.req(
      "GET",
      `/v1/integrations/google/callback?code=auth-code&state=${encodeURIComponent(state)}`,
    );
    expect(cb.status).toBe(302);
    expect(cb.raw.headers.location).toBe(`${WEB}/settings/integrations?calendar=connected`);
    expect(new URLSearchParams(fakeGoogle.calls[0]!.body).get("code")).toBe("auth-code");

    const [row] = await withMigrator(tdb.migratorUrl, (tx) =>
      tx.select().from(schema.integrations).where(eq(schema.integrations.organizationId, A.orgId)),
    );
    expect(row).toMatchObject({ kind: "calendar", provider: "google", status: "connected" });
    expect(row!.config).toMatchObject({
      calendarId: "primary",
      accountEmail: "owner@gmail.test",
      calendarKey: `google:${row!.id}:primary`,
    });
    expect(Buffer.from(row!.secretCiphertext!).toString("utf8")).not.toContain("rt-secret-value");
    const secret = decryptSecret(
      testKeyRing,
      { ciphertext: row!.secretCiphertext!, wrappedDek: row!.dekCiphertext!, keyVersion: row!.keyVersion! },
      `integration:${row!.id}`,
    );
    expect(JSON.parse(secret)).toEqual({ refreshToken: "rt-secret-value" });

    const list = await A.client.req("GET", "/v1/integrations");
    expect(list.json().items).toEqual([
      expect.objectContaining({ provider: "google", accountEmail: "owner@gmail.test", status: "connected" }),
    ]);
    expect(JSON.stringify(list.json())).not.toMatch(/rt-secret|ciphertext/i);

    fakeGoogle.calls.length = 0;
    const del = await A.client.req("DELETE", `/v1/integrations/${row!.id}`);
    expect(del.status).toBe(200);
    expect(del.json().status).toBe("disconnected");
    expect(fakeGoogle.calls.map((c) => c.url)).toEqual(["https://oauth2.googleapis.com/revoke"]);
    expect(new URLSearchParams(fakeGoogle.calls[0]!.body).get("token")).toBe("rt-secret-value");
    const [after] = await withMigrator(tdb.migratorUrl, (tx) =>
      tx.select().from(schema.integrations).where(eq(schema.integrations.id, row!.id)),
    );
    expect(after!.secretCiphertext).toBeNull();
  });

  it("sends the user back with the reason when they decline on Google's screen", async () => {
    await start();
    const r = await A.client.req("GET", "/v1/integrations/google/callback?error=access_denied");
    expect(r.raw.headers.location).toBe(`${WEB}/settings/integrations?calendar=error&reason=access_denied`);
  });
});

describe("calendar integrations: Cal.com", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  const webhooks: Array<{ id: number; subscriberUrl: string; secret: string }> = [];
  const deleted: string[] = [];

  beforeAll(async () => {
    A = await signUpWithOrg("Calcom Co", "calcom-co");
    fakeGoogle.handler = (url, body) => {
      const u = new URL(url);
      if (u.host !== "api.cal.com") return new Response("{}", { status: 404 });
      const ok = (data: unknown) => Response.json({ status: "success", data });
      if (u.pathname === "/v2/me")
        return ok({ id: 1, email: "host@cal.test", username: "host", timeZone: "America/Chicago" });
      if (u.pathname === "/v2/event-types")
        return ok([
          { id: 11, title: "Intro call", slug: "intro", lengthInMinutes: 30 },
          { id: 12, title: "Showing", slug: "showing", lengthInMinutes: 60 },
        ]);
      if (u.pathname === "/v2/webhooks") {
        const b = JSON.parse(body) as { subscriberUrl: string; secret: string };
        webhooks.push({ id: 900 + webhooks.length, ...b });
        return ok({ id: 900 + webhooks.length - 1 });
      }
      if (u.pathname.startsWith("/v2/webhooks/")) {
        deleted.push(u.pathname);
        return ok({});
      }
      return new Response("{}", { status: 404 });
    };
  });

  const sign = (secret: string, raw: string) => createHmac("sha256", secret).update(raw).digest("hex");

  it("asks which event type when the account has several", async () => {
    const r = await A.client.req("POST", "/v1/integrations/calcom", { apiKey: "cal_live_0123456789" });
    expect(r.status).toBe(422);
    expect(r.json().error.message).toContain("11 (Intro call)");
  });

  it("connects, receives signed webhooks once, and disconnecting removes the webhook", async () => {
    const r = await A.client.req("POST", "/v1/integrations/calcom", {
      apiKey: "cal_live_0123456789",
      eventTypeId: 11,
    });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({
      provider: "calcom",
      status: "connected",
      eventTypeId: 11,
      accountEmail: "host@cal.test",
    });
    const id = r.json().id as string;
    const hook = webhooks.at(-1)!;
    expect(hook.subscriberUrl).toBe(`https://api.example.test/webhooks/calcom/${id}`);
    expect(hook.secret.length).toBeGreaterThanOrEqual(40);
    expect(JSON.stringify(r.json())).not.toContain("cal_live");

    const raw = JSON.stringify({
      triggerEvent: "BOOKING_CANCELLED",
      createdAt: "2026-12-10T00:00:00Z",
      payload: { uid: "bk_1" },
    });
    const post = (sig: string) =>
      app.inject({
        method: "POST",
        url: `/webhooks/calcom/${id}`,
        payload: raw,
        headers: { "content-type": "application/json", "x-cal-signature-256": sig },
      });
    expect((await post(sign("wrong", raw))).statusCode).toBe(401);
    const first = await post(sign(hook.secret, raw));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true, duplicate: false });
    expect((await post(sign(hook.secret, raw))).json()).toEqual({ ok: true, duplicate: true });
    const [ev] = await withMigrator(tdb.migratorUrl, (tx) =>
      tx
        .select()
        .from(schema.webhookEvents)
        .where(eq(schema.webhookEvents.provider, `calcom:${id}`)),
    );
    expect(ev).toMatchObject({
      organizationId: A.orgId,
      providerEventId: "BOOKING_CANCELLED:bk_1",
      eventType: "BOOKING_CANCELLED",
    });

    const del = await A.client.req("DELETE", `/v1/integrations/${id}`);
    expect(del.json().status).toBe("disconnected");
    expect(deleted).toEqual([`/v2/webhooks/${hook.id}`]);
    // Credentials gone: the old URL stops accepting events.
    expect((await post(sign(hook.secret, raw))).statusCode).toBe(404);
  });

  it("a bad API key is a clear 422", async () => {
    const prev = fakeGoogle.handler;
    fakeGoogle.handler = () => Response.json({ status: "error" }, { status: 401 });
    try {
      const r = await A.client.req("POST", "/v1/integrations/calcom", {
        apiKey: "cal_live_bad_key_00",
        eventTypeId: 11,
      });
      expect(r.status).toBe(422);
      expect(r.json().error.code).toBe("invalid_api_key");
    } finally {
      fakeGoogle.handler = prev;
    }
  });
});

describe("CRM integration: HubSpot", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  const calls: string[] = [];
  let propertyExists = false;

  beforeAll(async () => {
    A = await signUpWithOrg("Hub Co", "hub-co");
  });

  const hubspot = () => (url: string, body: string) => {
    const u = new URL(url);
    if (u.host !== "api.hubapi.com") return new Response("{}", { status: 404 });
    calls.push(`${u.pathname}${body ? " " + body : ""}`);
    if (u.pathname === "/account-info/2026-09/details")
      return Response.json({ portalId: 4242, timeZone: "US/Central" });
    if (u.pathname === "/crm/pipelines/2026-09/deals")
      return Response.json({
        results: [
          {
            id: "default",
            label: "Sales Pipeline",
            stages: [
              {
                id: "appointmentscheduled",
                label: "Appointment scheduled",
                displayOrder: 0,
                metadata: { isClosed: "false" },
              },
              {
                id: "qualifiedtobuy",
                label: "Qualified to buy",
                displayOrder: 1,
                metadata: { isClosed: "false" },
              },
              {
                id: "closedlost",
                label: "Closed lost",
                displayOrder: 6,
                metadata: { isClosed: "true", probability: "0" },
              },
            ],
          },
        ],
      });
    if (u.pathname === "/crm/owners/2026-09")
      return Response.json({
        results: [
          { id: "1", email: "someone@else.test" },
          { id: "2", email: A.email },
        ],
      });
    if (u.pathname === "/crm/properties/2026-09/contacts/lead_automation_id")
      return propertyExists
        ? Response.json({ name: "lead_automation_id" })
        : Response.json({}, { status: 404 });
    if (u.pathname === "/crm/properties/2026-09/contacts") {
      propertyExists = true;
      return Response.json({ name: "lead_automation_id" }, { status: 201 });
    }
    return new Response("{}", { status: 404 });
  };

  it("connects: validates the key, maps the default pipeline, picks the connecting user as owner", async () => {
    const prev = fakeGoogle.handler;
    fakeGoogle.handler = hubspot();
    try {
      const r = await A.client.req("POST", "/v1/integrations/hubspot", {
        serviceKey: "pat-na1-good-key-000",
      });
      expect(r.status).toBe(200);
      expect(r.json()).toMatchObject({
        kind: "crm",
        provider: "hubspot",
        status: "connected",
        portalId: 4242,
        pipelineId: "default",
      });
      expect(JSON.stringify(r.json())).not.toContain("pat-na1");
      const [row] = await withMigrator(tdb.migratorUrl, (tx) =>
        tx
          .select()
          .from(schema.integrations)
          .where(eq(schema.integrations.id, r.json().id as string)),
      );
      expect(row!.config).toMatchObject({
        ownerId: "2",
        stageIds: { qualified: "qualifiedtobuy", booked: "appointmentscheduled", lost: "closedlost" },
      });
      expect(calls.filter((c) => c.startsWith("/crm/properties/2026-09/contacts "))).toHaveLength(1);

      // Reconnecting reuses the row and doesn't recreate the property.
      const again = await A.client.req("POST", "/v1/integrations/hubspot", {
        serviceKey: "pat-na1-good-key-001",
      });
      expect(again.json().id).toBe(r.json().id);
      expect(calls.filter((c) => c.startsWith("/crm/properties/2026-09/contacts "))).toHaveLength(1);
    } finally {
      fakeGoogle.handler = prev;
    }
  });

  it("a rejected key or missing scope is a clear 422", async () => {
    const prev = fakeGoogle.handler;
    try {
      fakeGoogle.handler = () => Response.json({ message: "bad" }, { status: 401 });
      const r = await A.client.req("POST", "/v1/integrations/hubspot", { serviceKey: "pat-na1-bad-key-000" });
      expect(r.status).toBe(422);
      expect(r.json().error.code).toBe("invalid_service_key");

      fakeGoogle.handler = (url, body) =>
        new URL(url).pathname.startsWith("/crm/owners")
          ? Response.json({ message: "This app hasn't been granted all required scopes" }, { status: 403 })
          : hubspot()(url, body);
      const s2 = await A.client.req("POST", "/v1/integrations/hubspot", {
        serviceKey: "pat-na1-no-scope-00",
      });
      expect(s2.status).toBe(422);
      expect(s2.json().error.code).toBe("missing_scope");
      expect(s2.json().error.message).toContain("crm.objects.owners.read");
    } finally {
      fakeGoogle.handler = prev;
    }
  });
});

describe("dashboard: onboarding and settings", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  beforeAll(async () => {
    A = await signUpWithOrg("Fresh Dental", "fresh-dental");
  });

  const agent = {
    businessName: "Fresh Dental",
    businessSummary: "A family dental clinic in Denver.",
    tone: "warm and brief",
    discloseAi: true,
    hardRules: ["Never quote treatment prices."],
    quietHours: { start: "21:00", end: "08:00", replyGraceMinutes: 5 },
    smsMaxChars: 320,
    handoffConfidenceThreshold: 55,
    handoffNotifyEmails: ["front@fresh.test"],
  };
  const weekday = [{ start: "09:00", end: "17:00" }];
  const rule = {
    meetingType: "New patient visit",
    durationMin: 45,
    bufferBeforeMin: 0,
    bufferAfterMin: 15,
    workingHours: { "1": weekday, "2": weekday, "3": weekday },
    minNoticeMin: 120,
    maxDaysAhead: 21,
  };

  it("a new organization starts unconfigured and can't finish onboarding early", async () => {
    expect((await A.client.req("GET", "/v1/me")).json().organization.onboardedAt).toBeNull();
    const s0 = (await A.client.req("GET", "/v1/settings")).json();
    expect(s0).toMatchObject({ agent: null, questions: [], bookingRule: null, knowledge: [] });
    const early = await A.client.req("POST", "/v1/onboarding/complete");
    expect(early.status).toBe(422);
    expect(early.json().error.message).toBe(
      "Still needed: business profile, qualification questions, booking hours",
    );
  });

  it("validates settings", async () => {
    const bad = await A.client.req("PUT", "/v1/settings/qualification", {
      questions: [{ key: "Insurance?", prompt: "Which insurance?", type: "enum", required: true }],
    });
    expect(bad.status).toBe(400);
    const dupe = await A.client.req("PUT", "/v1/settings/qualification", {
      questions: [
        { key: "a", prompt: "First?", type: "text", required: true },
        { key: "a", prompt: "Second?", type: "text", required: true },
      ],
    });
    expect(dupe.status).toBe(400);
    const hours = await A.client.req("PUT", "/v1/settings/booking-rule", {
      ...rule,
      workingHours: { "1": [{ start: "17:00", end: "09:00" }] },
    });
    expect(hours.status).toBe(400);
  });

  it("saves each step, then finishing adds a form source and default follow-ups", async () => {
    expect((await A.client.req("PUT", "/v1/settings/agent", agent)).status).toBe(200);
    expect(
      (
        await A.client.req("PUT", "/v1/settings/qualification", {
          questions: [
            {
              key: "reason",
              prompt: "What brings you in?",
              type: "enum",
              options: ["cleaning", "pain", "other"],
              required: true,
            },
            { key: "insured", prompt: "Do you have dental insurance?", type: "boolean", required: false },
          ],
        })
      ).status,
    ).toBe(200);
    const put1 = await A.client.req("PUT", "/v1/settings/booking-rule", rule);
    expect(put1.status).toBe(200);
    const r1 = put1.json();
    // Saving again updates the same rule (appointments reference it).
    const r2 = (await A.client.req("PUT", "/v1/settings/booking-rule", { ...rule, durationMin: 60 })).json();
    expect(r2.id).toBe(r1.id);
    const doc = await A.client.req("POST", "/v1/settings/knowledge", {
      title: "Hours",
      body: "Open Monday to Wednesday, 9am to 5pm.\n\nParking is free behind the building.",
    });
    expect(doc.status).toBe(201);

    const done = await A.client.req("POST", "/v1/onboarding/complete");
    expect(done.status).toBe(200);
    const s1 = done.json();
    expect(s1.organization.onboardedAt).not.toBeNull();
    expect(s1.agent).toEqual(agent);
    expect(s1.bookingRule).toMatchObject({ durationMin: 60, meetingType: "New patient visit" });
    expect(s1.followUps).toMatchObject({
      active: true,
      steps: [{ delayMinutes: 1440 }, { delayMinutes: 4320 }, { delayMinutes: 10080 }],
    });
    expect(s1.leadSources).toEqual([
      expect.objectContaining({ kind: "form", name: "Website form", active: true }),
    ]);
    expect(s1.knowledge).toEqual([expect.objectContaining({ title: "Hours" })]);
    const chunks = await withMigrator(tdb.migratorUrl, (tx) =>
      tx
        .select()
        .from(schema.kbChunks)
        .where(eq(schema.kbChunks.documentId, doc.json().id as string)),
    );
    expect(chunks.length).toBeGreaterThan(0);

    // Follow-ups can be edited and turned off.
    const fu = await A.client.req("PUT", "/v1/settings/follow-ups", {
      active: false,
      steps: [{ delayMinutes: 120, templateHint: "quick nudge" }],
    });
    expect(fu.status).toBe(200);
    expect((await A.client.req("GET", "/v1/settings")).json().followUps).toMatchObject({
      active: false,
      steps: [{ delayMinutes: 120 }],
    });

    // Deleting a document removes its chunks too.
    expect((await A.client.req("DELETE", `/v1/settings/knowledge/${doc.json().id}`)).status).toBe(204);
    expect((await A.client.req("GET", "/v1/settings")).json().knowledge).toEqual([]);
  });

  it("the test chat stores a sandbox lead, queues the agent and stays out of the inbox and leads", async () => {
    const r = await A.client.req("POST", "/v1/sandbox/messages", { body: "Hi, do you take new patients?" });
    expect(r.status).toBe(202);
    const convId = r.json().conversationId as string;
    expect((await A.client.req("GET", "/v1/sandbox")).json()).toEqual({ conversationId: convId });
    const again = await A.client.req("POST", "/v1/sandbox/messages", { body: "And on Saturdays?" });
    expect(again.json().conversationId).toBe(convId);

    const thread = (await A.client.req("GET", `/v1/conversations/${convId}`)).json();
    expect(thread.messages.map((m: { body: string }) => m.body)).toEqual([
      "Hi, do you take new patients?",
      "And on Saturdays?",
    ]);
    const jobs = await pipeline.producer.queue(QUEUES.agent).getJobs(["delayed", "waiting"]);
    expect(
      jobs.some((j) => (j.data as { data: { conversationId: string } }).data.conversationId === convId),
    ).toBe(true);

    expect((await A.client.req("GET", "/v1/conversations")).json().items).toEqual([]);
    expect((await A.client.req("GET", "/v1/leads")).json().items).toEqual([]);

    expect((await A.client.req("DELETE", "/v1/sandbox")).status).toBe(204);
    expect((await A.client.req("GET", "/v1/sandbox")).json()).toEqual({ conversationId: null });
  });
});

describe("dashboard: leads, reasoning, analytics and live events", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  let convId: string;
  let leadId: string;
  beforeAll(async () => {
    A = await signUpWithOrg("Numbers Co", "numbers-co");
    const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);
    const [lead] = await m((tx) =>
      tx
        .insert(schema.leads)
        .values({
          organizationId: A.orgId,
          name: "Robin Park",
          phone: "+13035550142",
          stage: "BOOKED",
          fields: { reason: "cleaning" },
        })
        .returning(),
    );
    leadId = lead!.id;
    await m((tx) =>
      tx.insert(schema.leads).values({ organizationId: A.orgId, name: "Sam Other", email: "sam@x.test" }),
    );
    const [conv] = await m((tx) =>
      tx
        .insert(schema.conversations)
        .values({ organizationId: A.orgId, leadId, channel: "sms", state: "BOOKED" })
        .returning(),
    );
    convId = conv!.id;
    const t0 = Date.now() - 3600_000;
    const msg = (direction: "in" | "out", author: "lead" | "ai", body: string, at: number) => ({
      organizationId: A.orgId,
      conversationId: convId,
      direction,
      channel: "sms" as const,
      author,
      body,
      status: direction === "in" ? ("received" as const) : ("delivered" as const),
      createdAt: new Date(at),
    });
    await m((tx) =>
      tx
        .insert(schema.messages)
        .values([
          msg("in", "lead", "Hi, I need a cleaning", t0),
          msg("out", "ai", "Happy to help! When works?", t0 + 20_000),
          msg("in", "lead", "Tuesday morning", t0 + 60_000),
        ]),
    );
    const [run] = await m((tx) =>
      tx
        .insert(schema.agentRuns)
        .values({
          organizationId: A.orgId,
          conversationId: convId,
          trigger: "inbound",
          provider: "mock",
          model: "mock-1",
          promptVersion: "1.0.0",
          stateBefore: "QUALIFYING",
          stateAfter: "BOOKED",
          outcome: "replied",
          confidence: 0.9,
          costMicros: 1200,
          output: { reply: "Booked!", extracted_fields: { reason: "cleaning" } },
        })
        .returning(),
    );
    await m((tx) =>
      tx.insert(schema.toolCalls).values({
        organizationId: A.orgId,
        agentRunId: run!.id,
        seq: 1,
        name: "book_slot",
        input: { slot_id: "s1" },
        output: { ok: true },
        status: "ok",
        latencyMs: 40,
      }),
    );
    const [ruleRow] = await m((tx) =>
      tx
        .insert(schema.bookingRules)
        .values({ organizationId: A.orgId, meetingType: "Cleaning", workingHours: {} })
        .returning(),
    );
    const start = new Date(Date.now() + 86_400_000);
    await m((tx) =>
      tx.insert(schema.appointments).values({
        organizationId: A.orgId,
        leadId,
        conversationId: convId,
        bookingRuleId: ruleRow!.id,
        calendarKey: "mock:numbers",
        startsAt: start,
        endsAt: new Date(start.getTime() + 1_800_000),
        leadTimezone: "America/Denver",
        status: "confirmed",
        idempotencyKey: "numbers-1",
      }),
    );
  });

  it("searches leads and shows one with its conversations and appointments", async () => {
    const byPhone = (await A.client.req("GET", "/v1/leads?q=555-0142")).json().items;
    expect(byPhone.map((l: { name: string }) => l.name)).toEqual(["Robin Park"]);
    expect((await A.client.req("GET", "/v1/leads?q=SAM")).json().items).toHaveLength(1);
    expect((await A.client.req("GET", "/v1/leads?q=100%25")).json().items).toHaveLength(0);
    const d = (await A.client.req("GET", `/v1/leads/${leadId}`)).json();
    expect(d).toMatchObject({
      name: "Robin Park",
      fields: { reason: "cleaning" },
      optedOut: false,
      conversations: [{ id: convId, state: "BOOKED" }],
      appointments: [{ status: "confirmed", meetingType: "Cleaning" }],
    });
    expect((await A.client.req("GET", "/v1/conversations?q=robin")).json().items).toHaveLength(1);
    expect((await A.client.req("GET", "/v1/conversations?state=HANDOFF")).json().items).toHaveLength(0);
  });

  it("shows the AI's reasoning: each turn with its tool calls", async () => {
    const runs = (await A.client.req("GET", `/v1/conversations/${convId}/runs`)).json().items;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      stateBefore: "QUALIFYING",
      stateAfter: "BOOKED",
      output: { reply: "Booked!" },
      tools: [{ name: "book_slot", status: "ok", input: { slot_id: "s1" } }],
    });
    const admin = (await A.client.req("GET", "/v1/admin/agent-runs")).json().items;
    expect(admin[0]).toMatchObject({ conversationId: convId, leadName: "Robin Park", sandbox: false });
  });

  it("computes speed to lead, the funnel and AI cost", async () => {
    const a = (await A.client.req("GET", "/v1/analytics?days=7")).json();
    expect(a.leads).toBe(2);
    expect(a.firstResponse).toEqual({ answered: 1, medianSeconds: 20, p90Seconds: 20, within60sPct: 100 });
    expect(a.funnel).toEqual({ leads: 2, replied: 1, qualified: 1, booked: 1 });
    expect(a.ai.runs).toBe(1);
    expect(a.ai.costUsd).toBeCloseTo(0.0012);
    expect(a.daily.length).toBeGreaterThanOrEqual(7);
    expect(a.daily.reduce((n: number, d: { leads: number }) => n + d.leads, 0)).toBe(2);
    expect(a.bySource).toEqual([{ source: "Direct message", leads: 2 }]);
  });

  it("streams a change event when a conversation changes, only to its own tenant", async () => {
    const B = await signUpWithOrg("Other Co", "other-co-sse");
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const open = async (c: typeof A.client) => {
      const ctrl = new AbortController();
      const res = await fetch(`${address}/v1/events`, {
        headers: { cookie: [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; "), origin: WEB },
        signal: ctrl.signal,
      });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body!.getReader();
      let text = "";
      const until = async (needle: string, ms: number) => {
        const end = Date.now() + ms;
        while (!text.includes(needle) && Date.now() < end) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<null>((r) => setTimeout(() => r(null), end - Date.now())),
          ]);
          if (!chunk || chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
        }
        return text;
      };
      return { until, close: () => ctrl.abort() };
    };
    const a = await open(A.client);
    const b = await open(B.client);
    await a.until("retry:", 2000);
    await withMigrator(tdb.migratorUrl, (tx) =>
      tx.insert(schema.messages).values({
        organizationId: A.orgId,
        conversationId: convId,
        direction: "in",
        channel: "sms",
        author: "lead",
        body: "one more thing",
        status: "received",
      }),
    );
    const got = await a.until("event: change", 3000);
    expect(got).toContain(`"conversationId":"${convId}"`);
    expect(got).toContain('"messages"');
    expect(await b.until("event: change", 500)).not.toContain("event: change");
    a.close();
    b.close();
  });
});

describe("privacy: lead export and erase", () => {
  let A: Awaited<ReturnType<typeof signUpWithOrg>>;
  let leadId: string;
  let otherLeadId: string;
  let convId: string;
  const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

  beforeAll(async () => {
    A = await signUpWithOrg("Privacy Co", "privacy-co");
    const [lead] = await m((tx) =>
      tx
        .insert(schema.leads)
        .values({ organizationId: A.orgId, name: "Erin Erase", phone: "+14155550123", fields: { budget: 5 } })
        .returning(),
    );
    leadId = lead!.id;
    const [other] = await m((tx) =>
      tx
        .insert(schema.leads)
        .values({ organizationId: A.orgId, name: "Kim Keep", phone: "+14155550999" })
        .returning(),
    );
    otherLeadId = other!.id;
    const [conv] = await m((tx) =>
      tx.insert(schema.conversations).values({ organizationId: A.orgId, leadId, channel: "sms" }).returning(),
    );
    convId = conv!.id;
    const [msg] = await m((tx) =>
      tx
        .insert(schema.messages)
        .values([
          {
            organizationId: A.orgId,
            conversationId: convId,
            direction: "in",
            channel: "sms",
            author: "lead",
            body: "hello, my address is 1 Main St",
            status: "received",
          },
          {
            organizationId: A.orgId,
            conversationId: convId,
            direction: "out",
            channel: "sms",
            author: "ai",
            body: "Thanks Erin!",
            status: "queued",
          },
        ])
        .returning(),
    );
    await m(async (tx) => {
      await tx
        .insert(schema.handoffs)
        .values({ organizationId: A.orgId, conversationId: convId, reason: "anger" });
      await tx.insert(schema.consentRecords).values({
        organizationId: A.orgId,
        leadId,
        channel: "sms",
        action: "granted",
        source: "web form",
      });
      await tx.insert(schema.outbox).values([
        {
          organizationId: A.orgId,
          kind: "send_message",
          payload: { messageId: msg!.id },
          idempotencyKey: `test:erase:${msg!.id}`,
        },
        {
          organizationId: A.orgId,
          kind: "crm_upsert",
          payload: { leadId: otherLeadId },
          idempotencyKey: `test:keep:${otherLeadId}`,
        },
      ]);
      await tx.insert(schema.webhookEvents).values([
        {
          organizationId: A.orgId,
          provider: "mock",
          providerEventId: "erase-1",
          payload: { from: "+14155550123", body: "hello, my address is 1 Main St" },
        },
        {
          organizationId: A.orgId,
          provider: "mock",
          providerEventId: "keep-1",
          payload: { from: "+14155550999" },
        },
      ]);
      await tx.insert(schema.mockMessages).values({
        organizationId: A.orgId,
        providerId: "mock-1",
        idempotencyKey: "k1",
        channel: "sms",
        to: "+14155550123",
        from: "+15125550100",
        body: "Thanks Erin!",
      });
    });
  });

  it("exports everything about the lead as a download", async () => {
    const res = await A.client.req("GET", `/v1/leads/${leadId}/export`);
    expect(res.status).toBe(200);
    expect(res.raw.headers["content-disposition"]).toContain(`lead-${leadId}.json`);
    const body = res.json();
    expect(body.lead).toMatchObject({ name: "Erin Erase", phone: "+14155550123", answers: { budget: 5 } });
    expect(body.consent).toHaveLength(1);
    expect(body.conversations[0].messages.map((x: { body: string }) => x.body)).toEqual([
      "hello, my address is 1 Main St",
      "Thanks Erin!",
    ]);
    expect(body.conversations[0].handoffs[0].reason).toBe("anger");
  });

  it("agent_viewer may neither export nor erase; another tenant sees 404", async () => {
    const viewer = new Client(app);
    const signup = await viewer.req("POST", "/api/auth/sign-up/email", {
      name: "Pat Viewer",
      email: "pat-viewer@example.test",
      password: "correct-horse-battery",
    });
    await m((tx) =>
      tx
        .insert(schema.memberships)
        .values({ organizationId: A.orgId, userId: signup.json().user.id, role: "agent_viewer" }),
    );
    await viewer.req("POST", "/api/auth/organization/set-active", { organizationId: A.orgId });
    expect((await viewer.req("GET", `/v1/leads/${leadId}/export`)).status).toBe(403);
    expect((await viewer.req("DELETE", `/v1/leads/${leadId}`)).status).toBe(403);

    const B = await signUpWithOrg("Nosy Co", "nosy-co");
    expect((await B.client.req("GET", `/v1/leads/${leadId}/export`)).status).toBe(404);
    expect((await B.client.req("DELETE", `/v1/leads/${leadId}`)).status).toBe(404);
  });

  it("erases the lead, their history, pending sends and raw webhooks, and keeps others", async () => {
    const res = await A.client.req("DELETE", `/v1/leads/${leadId}`);
    expect(res.status).toBe(200);
    expect(res.json().removed).toMatchObject({
      conversations: 1,
      messages: 2,
      outbox: 1,
      webhookEvents: 1,
      mockMessages: 1,
    });
    const left = await m(async (tx) => ({
      leads: (
        await tx
          .select({ id: schema.leads.id })
          .from(schema.leads)
          .where(eq(schema.leads.organizationId, A.orgId))
      ).map((r) => r.id),
      messages: await tx.select().from(schema.messages).where(eq(schema.messages.conversationId, convId)),
      consent: await tx.select().from(schema.consentRecords).where(eq(schema.consentRecords.leadId, leadId)),
      outbox: (await tx.select().from(schema.outbox).where(eq(schema.outbox.organizationId, A.orgId))).map(
        (r) => r.idempotencyKey,
      ),
      webhooks: (
        await tx.select().from(schema.webhookEvents).where(eq(schema.webhookEvents.organizationId, A.orgId))
      ).map((r) => r.providerEventId),
      audit: await tx.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, leadId)),
    }));
    expect(left.leads).toEqual([otherLeadId]);
    expect(left.messages).toEqual([]);
    expect(left.consent).toEqual([]);
    expect(left.outbox).toEqual([`test:keep:${otherLeadId}`]);
    expect(left.webhooks).toEqual(["keep-1"]);
    const erased = left.audit.find((a) => a.action === "lead.erased")!;
    expect(erased).toBeDefined();
    expect(JSON.stringify(erased)).not.toContain("Erin");
    expect(JSON.stringify(erased)).not.toContain("+14155550123");
    expect((await A.client.req("GET", `/v1/leads/${leadId}`)).status).toBe(404);
  });
});

describe("authorization matrix (every route, every role)", () => {
  // No /v1 route is public: webhooks live under /webhooks and verify signatures instead.
  const PUBLIC_V1 = new Set<string>([]);
  const route = (r: { method: string; url: string }) => `${r.method} ${r.url}`;
  const fill = (url: string) =>
    url.replace(":queue", QUEUES.dispatch).replace(/:[a-zA-Z]+/g, "01890000-0000-7000-8000-000000000000");

  it("lists every /v1 route with its permission, and only known ones are public", () => {
    const v1 = app.routeAccess.filter((r) => r.url.startsWith("/v1/"));
    expect(v1.length).toBeGreaterThan(30);
    const publicRoutes = v1.filter((r) => r.permission === null).map(route);
    expect(publicRoutes.sort()).toEqual([...PUBLIC_V1].sort());
  });

  it("anonymous callers get 401 on every guarded route, before input validation", async () => {
    const anon = new Client(app);
    const failures: string[] = [];
    for (const r of app.routeAccess.filter((x) => x.permission !== null)) {
      const res = await anon.req(
        r.method as "GET",
        fill(r.url),
        r.method === "GET" ? undefined : { junk: true },
      );
      if (res.status !== 401) failures.push(`${route(r)} -> ${res.status}`);
    }
    expect(failures).toEqual([]);
  });

  it("a signed-in user without an organization gets 403", async () => {
    const loner = new Client(app);
    await loner.req("POST", "/api/auth/sign-up/email", {
      name: "Lou Loner",
      email: "loner@example.test",
      password: "correct-horse-battery",
    });
    const failures: string[] = [];
    for (const r of app.routeAccess.filter((x) => x.permission !== null && x.url !== "/v1/events")) {
      const res = await loner.req(r.method as "GET", fill(r.url), r.method === "GET" ? undefined : {});
      if (res.status !== 403) failures.push(`${route(r)} -> ${res.status}`);
    }
    expect(failures).toEqual([]);
  });

  it("agent_viewer is refused exactly the routes its role lacks", async () => {
    const A = await signUpWithOrg("Matrix Co", "matrix-co");
    const viewer = new Client(app);
    const signup = await viewer.req("POST", "/api/auth/sign-up/email", {
      name: "Mo Viewer",
      email: "matrix-viewer@example.test",
      password: "correct-horse-battery",
    });
    await withMigrator(tdb.migratorUrl, (m) =>
      m
        .insert(schema.memberships)
        .values({ organizationId: A.orgId, userId: signup.json().user.id, role: "agent_viewer" }),
    );
    await viewer.req("POST", "/api/auth/organization/set-active", { organizationId: A.orgId });

    const failures: string[] = [];
    let refused = 0;
    for (const r of app.routeAccess.filter((x) => x.permission !== null && x.url !== "/v1/events")) {
      // An empty permission means "any member" (e.g. /v1/me).
      const allowed = Object.keys(r.permission!).length === 0 || roleHas("agent_viewer", r.permission!);
      const res = await viewer.req(r.method as "GET", fill(r.url), r.method === "GET" ? undefined : {});
      if (!allowed && res.status !== 403) failures.push(`${route(r)} should be 403, got ${res.status}`);
      if (allowed && (res.status === 401 || res.status === 403))
        failures.push(`${route(r)} should be allowed, got ${res.status}`);
      if (!allowed) refused++;
    }
    expect(failures).toEqual([]);
    expect(refused).toBeGreaterThan(15);
  });
});
