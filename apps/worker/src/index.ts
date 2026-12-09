import { createDatabase } from "@repo/db";
import { createLogger, type Logger } from "@repo/shared/logger";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { loadWorkerEnv, type WorkerEnv } from "./env";
import { startMetricsServer } from "./metrics";
import { wrapProcessor, type Handler } from "./processor";
import { defaultJobOptions, jitterBackoff, QUEUES, type QueueName } from "@repo/queue";

export { QUEUES, defaultJobOptions, jitterBackoff, type JobEnvelope } from "@repo/queue";
export { wrapProcessor } from "./processor";

/** BullMQ needs a dedicated connection with maxRetriesPerRequest: null for blocking commands. */
export const createRedis = (url: string) => new Redis(url, { maxRetriesPerRequest: null });

export function createWorker<T>(
  name: QueueName,
  handler: Handler<T>,
  opts: { connection: Redis; logger: Logger; concurrency: number },
) {
  return new Worker(name, wrapProcessor(name, opts.logger, handler), {
    connection: opts.connection,
    concurrency: opts.concurrency,
    settings: { backoffStrategy: jitterBackoff },
  });
}

/**
 * Starts all workers. Exported so a single-process deployment can run it next to the API
 * (ADR-0016). Phase 1 registers only the heartbeat processor; Phase 2 adds the pipeline.
 */
export async function startWorker(env: WorkerEnv = loadWorkerEnv()) {
  const logger = createLogger({
    name: "worker",
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV === "development",
  });
  const db = createDatabase({ url: env.DATABASE_URL, systemUrl: env.DATABASE_SYSTEM_URL });
  const connection = createRedis(env.REDIS_URL);

  const queues = Object.values(QUEUES).map((n) => new Queue(n, { connection, defaultJobOptions }));
  const workers = [
    createWorker<{ at: string }>(
      QUEUES.heartbeat,
      async (data) => {
        logger.info({ at: data.at }, "heartbeat");
      },
      { connection, logger, concurrency: env.WORKER_CONCURRENCY },
    ),
  ];
  for (const w of workers) {
    w.on("error", (err) => logger.error({ err }, "worker error"));
  }

  let healthy = true;
  connection.on("end", () => (healthy = false));
  connection.on("ready", () => (healthy = true));
  const metrics = startMetricsServer(queues, env.WORKER_METRICS_PORT, () => healthy);
  logger.info({ queues: queues.map((q) => q.name), metricsPort: env.WORKER_METRICS_PORT }, "worker started");

  const stop = async () => {
    // Finish in-flight jobs before exiting; BullMQ re-queues anything that doesn't finish.
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled(queues.map((q) => q.close()));
    metrics.close();
    await Promise.allSettled([db.close(), connection.quit()]);
  };
  return { logger, queues, workers, stop };
}
