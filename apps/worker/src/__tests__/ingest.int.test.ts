import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createDatabase, eq, schema as s, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { Producer, QUEUES, type AgentJob, type JobEnvelope } from "@repo/queue";
import { RetryableError } from "@repo/shared";
import { createLogger } from "@repo/shared/logger";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processIngest, type IngestDeps } from "../processors/ingest";

let tdb: TestDatabase;
let redisC: StartedRedisContainer;
let redis: Redis;
let db: Database;
let producer: Producer;
let deps: IngestDeps;
let orgId: string;
const OUR_NUMBER = "+15125550100";
let seq = 0;

beforeAll(async () => {
  [tdb, redisC] = await Promise.all([startTestDatabase(), new RedisContainer("redis:7.4-alpine").start()]);
  redis = new Redis(redisC.getConnectionUrl(), { maxRetriesPerRequest: null });
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  producer = new Producer(redis);
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "ingest",
    name: "Ingest Realty",
    ownerEmail: "o@ingest.test",
    smsNumber: OUR_NUMBER,
  }));
  deps = {
    db,
    producer,
    logger: createLogger({ name: "t", level: "silent" }),
    providerHandlesKeywords: () => false,
  };
}, 240_000);

afterAll(async () => {
  await producer?.close();
  await db?.close();
  redis?.disconnect();
  await Promise.allSettled([tdb?.stop(), redisC?.stop()]);
});

beforeEach(async () => {
  await producer.queue(QUEUES.agent).obliterate({ force: true });
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

async function storeEvent(
  provider: string,
  payload: unknown,
  opts: { eventType?: string; organizationId?: string } = {},
) {
  const [row] = await m((tx) =>
    tx
      .insert(s.webhookEvents)
      .values({
        provider,
        providerEventId: `e${++seq}`,
        eventType: opts.eventType ?? "inbound",
        payload: payload as object,
        organizationId: opts.organizationId,
      })
      .returning(),
  );
  return row!.id;
}

const ingest = (id: string, isLast = false) => processIngest(deps, id, { isLast });

async function inbound(from: string, body: string, id = `mock-${++seq}`) {
  const eventId = await storeEvent("mock", { id, channel: "sms", from, to: OUR_NUMBER, body });
  return { eventId, result: await ingest(eventId) };
}

async function agentJobs() {
  const jobs = await producer.queue(QUEUES.agent).getJobs(["delayed", "waiting"]);
  return jobs.map((j) => (j.data as JobEnvelope<AgentJob>).data);
}

const leadByPhone = async (phone: string) =>
  (await m((tx) => tx.select().from(s.leads).where(eq(s.leads.phone, phone))))[0];

describe("inbound messages", () => {
  it("creates lead, conversation and message, and schedules one agent run", async () => {
    const { eventId, result } = await inbound("(512) 555-0111", "Hi, is the house on Elm still available?");
    expect(result).toMatchObject({ status: "processed", organizationId: orgId });

    const lead = await leadByPhone("+15125550111");
    expect(lead).toMatchObject({ organizationId: orgId, stage: "NEW" });
    const msgs = await m((tx) => tx.select().from(s.messages).where(eq(s.messages.organizationId, orgId)));
    expect(msgs.filter((x) => x.body.startsWith("Hi, is the house"))).toHaveLength(1);
    const [ev] = await m((tx) => tx.select().from(s.webhookEvents).where(eq(s.webhookEvents.id, eventId)));
    expect(ev).toMatchObject({ status: "processed", organizationId: orgId });
    expect(await agentJobs()).toEqual([expect.objectContaining({ trigger: "inbound" })]);
  });

  it("is idempotent: reprocessing an event or a redelivered provider id adds nothing", async () => {
    const { eventId } = await inbound("+15125550112", "first", "dup-provider-id");
    expect(await ingest(eventId)).toEqual({ skipped: true });
    // Same provider message id arriving as a different webhook row (e.g. replay after a crash).
    await inbound("+15125550112", "first", "dup-provider-id");
    const lead = await leadByPhone("+15125550112");
    const msgs = await m((tx) =>
      tx.select().from(s.messages).where(eq(s.messages.providerId, "dup-provider-id")),
    );
    expect(msgs).toHaveLength(1);
    expect(lead).toBeTruthy();
  });

  it("debounces a burst into one agent run per conversation", async () => {
    for (const body of ["hey", "are you", "there?"]) await inbound("+15125550113", body);
    expect(await agentJobs()).toHaveLength(1);
  });

  it("never forks a lead or conversation under concurrent ingests", async () => {
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        inbound("+15125550114", `msg ${i}`).catch((e: unknown) => {
          // A raced insert surfaces as RetryableError; BullMQ would retry it. Do the same here.
          if (e instanceof RetryableError) return inbound("+15125550114", `msg ${i} retry`);
          throw e;
        }),
      ),
    );
    const leads = await m((tx) => tx.select().from(s.leads).where(eq(s.leads.phone, "+15125550114")));
    expect(leads).toHaveLength(1);
    const convs = await m((tx) =>
      tx.select().from(s.conversations).where(eq(s.conversations.leadId, leads[0]!.id)),
    );
    expect(convs).toHaveLength(1);
  });

  it("ignores messages to numbers no tenant owns", async () => {
    const id = await storeEvent("mock", {
      id: "x1",
      channel: "sms",
      from: "+15125550115",
      to: "+15125559999",
      body: "hi",
    });
    expect(await ingest(id)).toMatchObject({ status: "ignored" });
  });
});

describe("opt-out keywords", () => {
  const phone = "+15125550120";
  const outbound = async () => {
    const lead = await leadByPhone(phone);
    const rows = await m((tx) => tx.select().from(s.messages).where(eq(s.messages.direction, "out")));
    const convs = await m((tx) =>
      tx.select().from(s.conversations).where(eq(s.conversations.leadId, lead!.id)),
    );
    return rows.filter((r) => convs.some((c) => c.id === r.conversationId));
  };

  it("STOP opts out, records revocation, confirms once, and silences the agent", async () => {
    await inbound(phone, "hello");
    await producer.queue(QUEUES.agent).obliterate({ force: true });
    await inbound(phone, "STOP");

    const lead = await leadByPhone(phone);
    expect(lead!.optedOutAt).not.toBeNull();
    expect(lead!.stage).toBe("OPTED_OUT");
    const consent = await m((tx) =>
      tx.select().from(s.consentRecords).where(eq(s.consentRecords.leadId, lead!.id)),
    );
    expect(consent).toEqual([expect.objectContaining({ action: "revoked", source: "keyword" })]);
    const out = await outbound();
    expect(out).toHaveLength(1);
    expect(out[0]!.body).toMatch(/unsubscribed/);
    const [stopMsg] = await m((tx) => tx.select().from(s.messages).where(eq(s.messages.body, "STOP")));
    const [ob] = await m((tx) =>
      tx
        .select()
        .from(s.outbox)
        .where(eq(s.outbox.idempotencyKey, `keyword:${stopMsg!.id}`)),
    );
    expect(ob!.payload).toMatchObject({ allowOptedOut: true });

    await inbound(phone, "stop"); // repeated: no second confirmation
    await inbound(phone, "are you still there?"); // stored, but no agent run
    expect(await outbound()).toHaveLength(1);
    expect(await agentJobs()).toHaveLength(0);
  });

  it("START resubscribes an opted-out lead", async () => {
    await inbound(phone, "START");
    const lead = await leadByPhone(phone);
    expect(lead!.optedOutAt).toBeNull();
    expect((await outbound()).map((x) => x.body).at(-1)).toMatch(/resubscribed/);
  });

  it("treats 'please cancel my appointment' as a normal message", async () => {
    await inbound("+15125550121", "please cancel my appointment");
    expect((await leadByPhone("+15125550121"))!.optedOutAt).toBeNull();
    expect(await agentJobs()).toHaveLength(1);
  });

  it("leaves the confirmation to the provider when it handles keywords itself", async () => {
    const saved = deps.providerHandlesKeywords;
    deps.providerHandlesKeywords = () => true;
    try {
      await inbound("+15125550122", "STOP");
      expect((await leadByPhone("+15125550122"))!.optedOutAt).not.toBeNull();
      const lead = await leadByPhone("+15125550122");
      const convs = await m((tx) =>
        tx.select().from(s.conversations).where(eq(s.conversations.leadId, lead!.id)),
      );
      const out = await m((tx) =>
        tx.select().from(s.messages).where(eq(s.messages.conversationId, convs[0]!.id)),
      );
      expect(out.filter((x) => x.direction === "out")).toHaveLength(0);
    } finally {
      deps.providerHandlesKeywords = saved;
    }
  });
});

describe("delivery status callbacks", () => {
  it("moves status forward only, and retries until the message exists", async () => {
    await inbound("+15125550130", "hi");
    const lead = await leadByPhone("+15125550130");
    const [conv] = await m((tx) =>
      tx.select().from(s.conversations).where(eq(s.conversations.leadId, lead!.id)),
    );
    const status = (MessageStatus: string) =>
      storeEvent("twilio", { MessageSid: "SM_status_1", MessageStatus }, { eventType: "status" });

    // Callback before dispatch recorded the provider id: retry, and give up on the last attempt.
    const early = await status("sent");
    await expect(ingest(early)).rejects.toBeInstanceOf(RetryableError);
    expect(await ingest(early, true)).toMatchObject({ status: "ignored" });

    await m((tx) =>
      tx.insert(s.messages).values({
        organizationId: orgId,
        conversationId: conv!.id,
        direction: "out",
        channel: "sms",
        author: "ai",
        body: "Hello!",
        providerId: "SM_status_1",
        status: "sent",
      }),
    );
    await ingest(await status("delivered"));
    await ingest(await status("sent")); // late, out of order
    await ingest(await status("failed")); // never overrides delivered
    const [msg] = await m((tx) =>
      tx.select().from(s.messages).where(eq(s.messages.providerId, "SM_status_1")),
    );
    expect(msg!.status).toBe("delivered");
  });
});

describe("new leads", () => {
  const lead = (payload: object) =>
    storeEvent(`lead:${formSourceId}`, payload, { eventType: "new_lead", organizationId: orgId });
  let formSourceId: string;
  beforeAll(async () => {
    const [src] = await m((tx) =>
      tx.select().from(s.leadSources).where(eq(s.leadSources.publicKey, "ingest-website-form")),
    );
    formSourceId = src!.id;
  });

  it("with SMS consent: SMS conversation, consent evidence, agent run", async () => {
    await ingest(
      await lead({
        name: "Ana Diaz",
        phone: "512-555-0140",
        message: "Looking for a 3 bed",
        consent_text: "I agree to texts",
      }),
    );
    const l = await leadByPhone("+15125550140");
    expect(l).toMatchObject({ name: "Ana Diaz", sourceId: formSourceId });
    const convs = await m((tx) => tx.select().from(s.conversations).where(eq(s.conversations.leadId, l!.id)));
    expect(convs.map((c) => c.channel)).toEqual(["sms"]);
    const consent = await m((tx) =>
      tx.select().from(s.consentRecords).where(eq(s.consentRecords.leadId, l!.id)),
    );
    expect(consent.map((c) => c.evidence)).toEqual(["I agree to texts", "I agree to texts"]);
    expect(await agentJobs()).toEqual([
      expect.objectContaining({ trigger: "new_lead", conversationId: convs[0]!.id }),
    ]);
  });

  it("without consent but with email: emails instead", async () => {
    await ingest(await lead({ name: "Bo", phone: "512-555-0141", email: "Bo@Example.com" }));
    const l = await leadByPhone("+15125550141");
    expect(l!.email).toBe("bo@example.com");
    const convs = await m((tx) => tx.select().from(s.conversations).where(eq(s.conversations.leadId, l!.id)));
    expect(convs.map((c) => c.channel)).toEqual(["email"]);
    expect(await agentJobs()).toHaveLength(1);
  });

  it("phone only, no consent: no outreach, hands off to staff", async () => {
    await ingest(await lead({ name: "Cy", phone: "512-555-0142" }));
    const l = await leadByPhone("+15125550142");
    const convs = await m((tx) => tx.select().from(s.conversations).where(eq(s.conversations.leadId, l!.id)));
    const handoffs = await m((tx) =>
      tx.select().from(s.handoffs).where(eq(s.handoffs.conversationId, convs[0]!.id)),
    );
    expect(handoffs).toHaveLength(1);
    expect(await agentJobs()).toHaveLength(0);
  });

  it("a repeat submission merges into the same lead", async () => {
    await ingest(
      await lead({ phone: "512-555-0140", email: "ana@example.com", consent_text: "I agree to texts" }),
    );
    const all = await m((tx) => tx.select().from(s.leads).where(eq(s.leads.phone, "+15125550140")));
    expect(all).toHaveLength(1);
    expect(all[0]!.email).toBe("ana@example.com");
  });
});

describe("follow-ups and inbound", () => {
  it("a lead message cancels the conversation's pending follow-up", async () => {
    await inbound("+15125550177", "hello");
    const lead = await leadByPhone("+15125550177");
    const [conv] = await m((tx) =>
      tx.select().from(s.conversations).where(eq(s.conversations.leadId, lead!.id)),
    );
    const [job] = await m((tx) =>
      tx
        .insert(s.scheduledJobs)
        .values({
          organizationId: orgId,
          conversationId: conv!.id,
          kind: "follow_up",
          runAt: new Date(Date.now() + 86_400_000),
          dedupeKey: `fu-test-${conv!.id}`,
          payload: { stepNo: 1 },
        })
        .returning(),
    );
    await inbound("+15125550177", "still interested");
    const [after] = await m((tx) => tx.select().from(s.scheduledJobs).where(eq(s.scheduledJobs.id, job!.id)));
    expect(after!.status).toBe("cancelled");
  });
});
