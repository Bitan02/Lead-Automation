import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createAuth } from "@repo/auth/server";
import { createDatabase, eq, schema, type Database } from "@repo/db";
import { seed } from "@repo/db/testing";
import { startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { hmacSha256Hex, svixSignature, twilioSignature } from "@repo/integrations";
import { QUEUES } from "@repo/queue";
import { encryptSecret } from "@repo/shared/crypto";
import { createLogger } from "@repo/shared/logger";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type App } from "../server";
import { PUBLIC_API_URL, TEST_RESEND_SECRET, TEST_TWILIO_TOKEN, pipelineDeps, testKeyRing } from "./harness";

let tdb: TestDatabase;
let redisC: StartedRedisContainer;
let redis: Redis;
let db: Database;
let app: App;
let pipeline: ReturnType<typeof pipelineDeps>;
let orgId: string;
const HOOK_SECRET = "zapier-hook-secret";

beforeAll(async () => {
  [tdb, redisC] = await Promise.all([startTestDatabase(), new RedisContainer("redis:7.4-alpine").start()]);
  redis = new Redis(redisC.getConnectionUrl());
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  pipeline = pipelineDeps(redisC.getConnectionUrl());
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "hooks",
    name: "Hooks Inc",
    ownerEmail: "o@hooks.test",
    smsNumber: "+15125550100",
  }));
  // Give the webhook lead source a signing secret.
  await withMigrator(tdb.migratorUrl, async (m) => {
    const [src] = await m
      .select()
      .from(schema.leadSources)
      .where(eq(schema.leadSources.publicKey, "hooks-zapier"));
    const enc = encryptSecret(testKeyRing, HOOK_SECRET, `lead_source:${src!.id}`);
    await m
      .update(schema.leadSources)
      .set({ secretCiphertext: enc.ciphertext, dekCiphertext: enc.wrappedDek, keyVersion: enc.keyVersion })
      .where(eq(schema.leadSources.id, src!.id));
  });
  const WEB = "http://localhost:3000";
  app = await buildServer({
    db,
    redis,
    auth: createAuth({
      db,
      secret: "x".repeat(40),
      baseURL: WEB,
      trustedOrigins: [WEB],
      sendEmail: async () => {},
      production: false,
    }),
    logger: createLogger({ name: "t", level: "silent" }),
    webOrigin: WEB,
    authRateLimitPerMin: 1000,
    apiRateLimitPerMin: 1000,
    ...pipeline,
  });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await pipeline?.close();
  await db?.close();
  redis?.disconnect();
  await Promise.allSettled([tdb?.stop(), redisC?.stop()]);
});

const events = () => withMigrator(tdb.migratorUrl, (m) => m.select().from(schema.webhookEvents));
const ingestJob = (id: string) => pipeline.producer.queue(QUEUES.ingest).getJob(id);

function twilioPost(path: string, params: Record<string, string>, token = TEST_TWILIO_TOKEN) {
  return app.inject({
    method: "POST",
    url: path,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": twilioSignature(token, PUBLIC_API_URL + path, params),
    },
    payload: new URLSearchParams(params).toString(),
  });
}

describe("Twilio webhooks", () => {
  const params = { MessageSid: "SM_tw_1", From: "+15125550111", To: "+15125550100", Body: "Hi there" };

  it("rejects a bad signature and stores nothing", async () => {
    const res = await twilioPost("/webhooks/twilio/inbound", params, "wrong-token");
    expect(res.statusCode).toBe(401);
    expect(await events()).toHaveLength(0);
  });

  it("stores a signed inbound message once and enqueues one ingest job", async () => {
    const first = await twilioPost("/webhooks/twilio/inbound", params);
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toContain("text/xml");
    const again = await twilioPost("/webhooks/twilio/inbound", params); // Twilio redelivery
    expect(again.statusCode).toBe(200);

    const rows = (await events()).filter((e) => e.provider === "twilio");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      providerEventId: "in:SM_tw_1",
      status: "received",
      organizationId: null,
    });
    expect(await ingestJob(rows[0]!.id)).toBeTruthy();
  });

  it("stores each delivery status separately", async () => {
    for (const MessageStatus of ["sent", "delivered", "delivered"]) {
      expect(
        (await twilioPost("/webhooks/twilio/status", { MessageSid: "SM_out_1", MessageStatus })).statusCode,
      ).toBe(200);
    }
    const ids = (await events()).map((e) => e.providerEventId);
    expect(ids).toEqual(expect.arrayContaining(["status:SM_out_1:sent", "status:SM_out_1:delivered"]));
    expect(ids.filter((i) => i.startsWith("status:SM_out_1"))).toHaveLength(2);
  });
});

describe("Resend webhook", () => {
  const body = JSON.stringify({
    type: "email.received",
    data: { email_id: "em_1", from: "a@b.com", to: ["leads@hooks.test"] },
  });
  const post = (headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/webhooks/resend",
      headers: { "content-type": "application/json", ...headers },
      payload: body,
    });

  it("verifies the Svix signature over the raw body", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = svixSignature(TEST_RESEND_SECRET, "msg_1", ts, body);
    expect(
      (await post({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": `v1,${sig}` })).statusCode,
    ).toBe(200);
    expect(
      (await post({ "svix-id": "msg_2", "svix-timestamp": ts, "svix-signature": `v1,${sig}` })).statusCode,
    ).toBe(401);
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const oldSig = svixSignature(TEST_RESEND_SECRET, "msg_3", old, body);
    expect(
      (await post({ "svix-id": "msg_3", "svix-timestamp": old, "svix-signature": `v1,${oldSig}` }))
        .statusCode,
    ).toBe(401);
    expect((await events()).filter((e) => e.provider === "resend").map((e) => e.providerEventId)).toEqual([
      "msg_1",
    ]);
  });
});

describe("lead capture", () => {
  it("accepts a public form lead, tagged with its tenant, and dedupes identical retries", async () => {
    const payload = { name: "Ana", phone: "512-555-0123", consent_text: "I agree to receive texts" };
    const post = () => app.inject({ method: "POST", url: "/webhooks/leads/hooks-website-form", payload });
    expect((await post()).statusCode).toBe(202);
    expect((await post()).json()).toMatchObject({ duplicate: true });
    const rows = (await events()).filter((e) => e.eventType === "new_lead");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.organizationId).toBe(orgId);
  });

  it("drops honeypot submissions quietly and rejects leads without contact info", async () => {
    const bot = await app.inject({
      method: "POST",
      url: "/webhooks/leads/hooks-website-form",
      payload: { phone: "5125550199", website: "x" },
    });
    expect(bot.statusCode).toBe(202);
    const bad = await app.inject({
      method: "POST",
      url: "/webhooks/leads/hooks-website-form",
      payload: { name: "Nobody" },
    });
    expect(bad.statusCode).toBe(422);
    expect((await events()).filter((e) => e.eventType === "new_lead")).toHaveLength(1);
  });

  it("requires a valid HMAC for webhook sources", async () => {
    const body = JSON.stringify({ email: "zap@lead.test", name: "Zap" });
    const post = (sig?: string) =>
      app.inject({
        method: "POST",
        url: "/webhooks/leads/hooks-zapier",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "zap-1",
          ...(sig ? { "x-signature": sig } : {}),
        },
        payload: body,
      });
    expect((await post()).statusCode).toBe(401);
    expect((await post("sha256=" + hmacSha256Hex("wrong", body))).statusCode).toBe(401);
    expect((await post("sha256=" + hmacSha256Hex(HOOK_SECRET, body))).statusCode).toBe(202);
    const row = (await events()).find((e) => e.providerEventId === "key:zap-1");
    expect(row?.organizationId).toBe(orgId);
  });

  it("404s for unknown sources", async () => {
    expect(
      (await app.inject({ method: "POST", url: "/webhooks/leads/nope", payload: { phone: "5125550123" } }))
        .statusCode,
    ).toBe(404);
  });
});

describe("mock inbound", () => {
  it("is accepted without a signature (dev/e2e only)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/mock/inbound",
      payload: { id: "mock-1", channel: "sms", from: "+15125550111", to: "+15125550100", body: "hello" },
    });
    expect(res.statusCode).toBe(200);
  });
});
