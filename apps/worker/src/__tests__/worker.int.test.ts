import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { FatalError, RetryableError } from "@repo/shared";
import { createLogger } from "@repo/shared/logger";
import { Queue, QueueEvents, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedis, createWorker } from "../index";
import { defaultJobOptions, type JobEnvelope } from "@repo/queue";

let redisC: StartedRedisContainer;
let connection: Redis;
const logger = createLogger({ name: "worker-test", level: "silent" });

beforeAll(async () => {
  redisC = await new RedisContainer("redis:7.4-alpine").start();
  connection = createRedis(redisC.getConnectionUrl());
}, 120_000);

afterAll(async () => {
  await connection?.quit();
  await redisC?.stop();
});

async function run(
  name: string,
  handler: (data: { n: number }, job: Job<JobEnvelope<{ n: number }>>) => Promise<unknown>,
) {
  const queue = new Queue(name, { connection, defaultJobOptions: { ...defaultJobOptions, attempts: 4 } });
  const events = new QueueEvents(name, { connection: createRedis(redisC.getConnectionUrl()) });
  await events.waitUntilReady();
  const worker = createWorker(name as never, handler, { connection, logger, concurrency: 1 });
  return { queue, events, worker, close: () => Promise.all([worker.close(), queue.close(), events.close()]) };
}

describe("worker pipeline", () => {
  it("retries a retryable failure, then succeeds", async () => {
    let calls = 0;
    const t = await run("retry-test", async () => {
      calls++;
      if (calls < 3) throw new RetryableError("provider busy", { retryAfterMs: 50 });
      return "done";
    });
    try {
      const job = await t.queue.add("x", { orgId: undefined, data: { n: 1 } });
      await expect(job.waitUntilFinished(t.events, 20_000)).resolves.toBe("done");
      expect(calls).toBe(3);
    } finally {
      await t.close();
    }
  });

  it("sends a fatal failure straight to the failed set (DLQ) without retrying", async () => {
    let calls = 0;
    const t = await run("fatal-test", async () => {
      calls++;
      throw new FatalError("invalid phone number");
    });
    try {
      const job = await t.queue.add("x", { data: { n: 1 } });
      await expect(job.waitUntilFinished(t.events, 20_000)).rejects.toThrow("invalid phone number");
      expect(calls).toBe(1);
      expect(await t.queue.getFailedCount()).toBe(1);
    } finally {
      await t.close();
    }
  });

  it("a failed job can be replayed from the DLQ", async () => {
    let fail = true;
    const t = await run("replay-test", async () => {
      if (fail) throw new FatalError("downstream rejected");
      return "replayed";
    });
    try {
      const job = await t.queue.add("x", { data: { n: 1 } });
      await expect(job.waitUntilFinished(t.events, 20_000)).rejects.toThrow();
      fail = false;
      const [failed] = await t.queue.getFailed();
      await failed!.retry("failed");
      await expect(failed!.waitUntilFinished(t.events, 20_000)).resolves.toBe("replayed");
    } finally {
      await t.close();
    }
  });

  it("deduplicates jobs by id (idempotent enqueue)", async () => {
    const t = await run("dedupe-test", async () => "ok");
    try {
      await t.worker.pause();
      await t.queue.add("x", { data: { n: 1 } }, { jobId: "provider-msg-1" });
      await t.queue.add("x", { data: { n: 2 } }, { jobId: "provider-msg-1" });
      expect(await t.queue.count()).toBe(1);
    } finally {
      await t.close();
    }
  });
});
