import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createDatabase, eq, queueOutboundMessage, schema as s, sql, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { FatalError, MockMessagingAdapter } from "@repo/integrations";
import { Producer, QUEUES } from "@repo/queue";
import { RetryableError } from "@repo/shared";
import { generateKey } from "@repo/shared/crypto";
import { createLogger } from "@repo/shared/logger";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorker } from "../index";
import { loadWorkerEnv } from "../env";
import { PgMockStore } from "../mock-store";
import { processDispatch, RECONCILE_GRACE_MS, type DispatchDeps } from "../processors/dispatch";
import { relayOnce } from "../processors/relay";

let tdb: TestDatabase;
let redisC: StartedRedisContainer;
let redis: Redis;
let db: Database;
let producer: Producer;
let mock: MockMessagingAdapter;
let deps: DispatchDeps;
let orgId: string;
const logger = createLogger({ name: "t", level: "silent" });
const OUR_NUMBER = "+15125550100";
let n = 0;

beforeAll(async () => {
  [tdb, redisC] = await Promise.all([startTestDatabase(), new RedisContainer("redis:7.4-alpine").start()]);
  redis = new Redis(redisC.getConnectionUrl(), { maxRetriesPerRequest: null });
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  producer = new Producer(redis);
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "disp",
    name: "Dispatch Co",
    ownerEmail: "o@disp.test",
    smsNumber: OUR_NUMBER,
  }));
  mock = new MockMessagingAdapter(new PgMockStore(db));
  deps = { db, logger, adapterFor: () => mock };
}, 240_000);

afterAll(async () => {
  await producer?.close();
  await db?.close();
  redis?.disconnect();
  await Promise.allSettled([tdb?.stop(), redisC?.stop()]);
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

/** A lead + conversation with one queued outbound message. */
async function queued(
  opts: {
    author?: "ai" | "human" | "system";
    allowOptedOut?: boolean;
    optedOut?: boolean;
    control?: "ai" | "human";
  } = {},
) {
  const phone = `+1512555${String(2000 + ++n).padStart(4, "0")}`;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({ organizationId: orgId, phone, optedOutAt: opts.optedOut ? new Date() : null })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms", control: opts.control ?? "ai" })
      .returning(),
  );
  const r = await db.withTenant(orgId, (tx) =>
    queueOutboundMessage(tx, {
      organizationId: orgId,
      conversationId: conv!.id,
      channel: "sms",
      body: `Hello lead ${n}`,
      author: opts.author ?? "ai",
      allowOptedOut: opts.allowOptedOut,
    }),
  );
  return { ...r, phone };
}

const dispatch = (outboxId: string, isLast = false) => processDispatch(deps, orgId, outboxId, { isLast });
const message = async (id: string) =>
  (await m((tx) => tx.select().from(s.messages).where(eq(s.messages.id, id))))[0]!;
const outboxRow = async (id: string) =>
  (await m((tx) => tx.select().from(s.outbox).where(eq(s.outbox.id, id))))[0]!;
const sentTo = async (phone: string) =>
  m((tx) => tx.select().from(s.mockMessages).where(eq(s.mockMessages.to, phone)));

describe("relay", () => {
  it("claims each pending row exactly once, even with competing relays", async () => {
    await m((tx) => tx.update(s.outbox).set({ status: "done" })); // isolate from other tests
    const rows = await Promise.all(Array.from({ length: 12 }, () => queued()));
    const counts = await Promise.all([
      relayOnce({ db, producer, logger }),
      relayOnce({ db, producer, logger }),
      relayOnce({ db, producer, logger }),
    ]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(12);
    for (const r of rows) {
      expect((await outboxRow(r.outboxId)).status).toBe("dispatched");
      expect(await producer.queue(QUEUES.dispatch).getJob(r.outboxId)).toBeTruthy();
    }
  });
});

describe("dispatch", () => {
  it("sends once, records the provider id, and is idempotent on re-run", async () => {
    const q = await queued();
    expect(await dispatch(q.outboxId)).toMatchObject({ status: "delivered" });
    expect(await dispatch(q.outboxId)).toEqual({ status: "done" });
    expect(await sentTo(q.phone)).toHaveLength(1);
    const msg = await message(q.messageId);
    expect(msg.status).toBe("delivered");
    expect(msg.providerId).toMatch(/^MOCK/);
    expect((await outboxRow(q.outboxId)).status).toBe("done");
    const [ledger] = await m((tx) =>
      tx.select().from(s.usageLedger).where(eq(s.usageLedger.organizationId, orgId)),
    );
    expect(ledger!.messagesSent).toBeGreaterThan(0);
  });

  it("retries a transient failure and sends exactly once", async () => {
    const q = await queued();
    mock.failNext("retryable");
    await expect(dispatch(q.outboxId)).rejects.toBeInstanceOf(RetryableError);
    expect((await message(q.messageId)).status).toBe("queued");
    await dispatch(q.outboxId);
    expect(await sentTo(q.phone)).toHaveLength(1);
  });

  it("reconciles instead of resending when the provider got it but we didn't hear back", async () => {
    const q = await queued();
    mock.failNext("unknown_sent");
    await expect(dispatch(q.outboxId)).rejects.toBeInstanceOf(RetryableError);
    expect((await message(q.messageId)).status).toBe("unknown");
    expect(await dispatch(q.outboxId)).toMatchObject({ status: "reconciled" });
    expect(await sentTo(q.phone)).toHaveLength(1);
  });

  it("resends after the grace period when the provider never got it", async () => {
    const q = await queued();
    mock.failNext("unknown_not_sent");
    await expect(dispatch(q.outboxId)).rejects.toBeInstanceOf(RetryableError);
    // Within the grace period: wait for the provider's list to catch up.
    await expect(dispatch(q.outboxId)).rejects.toThrow(/waiting for provider/);
    await m((tx) =>
      tx
        .update(s.messages)
        .set({ updatedAt: sql`now() - interval '${sql.raw(String(RECONCILE_GRACE_MS / 1000 + 5))} seconds'` })
        .where(eq(s.messages.id, q.messageId)),
    );
    await dispatch(q.outboxId);
    expect(await sentTo(q.phone)).toHaveLength(1);
  });

  it("a fatal provider error fails the message and kills the outbox row", async () => {
    const q = await queued();
    mock.failNext("fatal");
    await expect(dispatch(q.outboxId)).rejects.toBeInstanceOf(FatalError);
    expect(await message(q.messageId)).toMatchObject({ status: "failed", errorCode: "rejected" });
    expect((await outboxRow(q.outboxId)).status).toBe("dead");
  });

  it("gives up after the last retry", async () => {
    const q = await queued();
    mock.failNext("retryable");
    await expect(dispatch(q.outboxId, true)).rejects.toBeInstanceOf(FatalError);
    expect(await message(q.messageId)).toMatchObject({ status: "failed", errorCode: "retries_exhausted" });
  });

  it("blocks messages to opted-out leads, but lets the opt-out confirmation through", async () => {
    const blocked = await queued({ optedOut: true });
    expect(await dispatch(blocked.outboxId)).toEqual({ status: "blocked_opted_out" });
    expect(await message(blocked.messageId)).toMatchObject({ status: "failed", errorCode: "opted_out" });
    expect(await sentTo(blocked.phone)).toHaveLength(0);

    const confirmation = await queued({ optedOut: true, author: "system", allowOptedOut: true });
    await dispatch(confirmation.outboxId);
    expect(await sentTo(confirmation.phone)).toHaveLength(1);
  });

  it("drops queued AI messages once staff has taken over", async () => {
    const ai = await queued({ control: "human" });
    expect(await dispatch(ai.outboxId)).toEqual({ status: "blocked_human_takeover" });
    const staff = await queued({ control: "human", author: "human" });
    await dispatch(staff.outboxId);
    expect(await sentTo(staff.phone)).toHaveLength(1);
  });
});

describe("end to end through real queues", () => {
  it("inbound STOP -> ingest -> outbox -> NOTIFY -> relay -> dispatch -> mock provider", async () => {
    const env = loadWorkerEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: tdb.appUrl,
      DATABASE_SYSTEM_URL: tdb.systemUrl,
      REDIS_URL: redisC.getConnectionUrl(),
      WORKER_METRICS_PORT: "0",
      ENCRYPTION_KEYS: `1:${generateKey()}`,
      ENCRYPTION_ACTIVE_KEY_VERSION: "1",
    });
    const worker = await startWorker(env);
    try {
      const [ev] = await m((tx) =>
        tx
          .insert(s.webhookEvents)
          .values({
            provider: "mock",
            providerEventId: "e2e-1",
            eventType: "inbound",
            payload: { id: "e2e-1", channel: "sms", from: "+15125553333", to: OUR_NUMBER, body: "STOP" },
          })
          .returning(),
      );
      const started = Date.now();
      await producer.ingest(ev!.id);
      let sent: Awaited<ReturnType<typeof sentTo>> = [];
      while (Date.now() - started < 15_000) {
        sent = await sentTo("+15125553333");
        if (sent.length) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatch(/unsubscribed/);
      // Well inside the 60 s promise even with polling overhead.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await worker.stop();
    }
  });
});
