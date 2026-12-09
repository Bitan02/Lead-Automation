import { createDatabase } from "@repo/db";
import { integrationSecret } from "@repo/agent";
import { parseKeyRing } from "@repo/shared/crypto";
import { crmResolver, processCrmSync } from "./processors/crm";
import { Producer, type AgentJob, type DispatchJob, type IngestJob, type ScheduledJob } from "@repo/queue";
import { FatalError } from "@repo/shared";
import { createLogger, type Logger } from "@repo/shared/logger";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { loadWorkerEnv, type WorkerEnv } from "./env";
import { startMetricsServer } from "./metrics";
import { createMessaging } from "./adapters";
import { wrapProcessor, type Handler } from "./processor";
import { createAgentAdapters, processAgent } from "./processors/agent";
import { processDispatch } from "./processors/dispatch";
import { processStaffNotification } from "./processors/notify";
import { createSmtpSender } from "@repo/integrations";
import { processIngest } from "./processors/ingest";
import { startRelay } from "./processors/relay";
import { processScheduled, startScheduler } from "./processors/scheduler";
import { startReconciler } from "./processors/reconcile";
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

const isLastAttempt = (job: { attemptsMade: number; opts: { attempts?: number } }) =>
  job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

/**
 * Starts all workers and the outbox relay. Exported so a single-process deployment can run it
 * next to the API (ADR-0016).
 */
export async function startWorker(env: WorkerEnv = loadWorkerEnv()) {
  const logger = createLogger({
    name: "worker",
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV === "development",
  });
  const db = createDatabase({
    url: env.DATABASE_URL,
    systemUrl: env.DATABASE_SYSTEM_URL,
    // Agent turns hold a connection during LLM calls; leave room for the other queues.
    max: env.DATABASE_POOL_MAX ?? Math.max(10, env.AGENT_CONCURRENCY + 6),
  });
  const connection = createRedis(env.REDIS_URL);

  const queues = Object.values(QUEUES).map((n) => new Queue(n, { connection, defaultJobOptions }));
  const producer = new Producer(connection);
  const messaging = createMessaging(env, db);
  const opts = { connection, logger, concurrency: env.WORKER_CONCURRENCY };
  const agent = createAgentAdapters(env, db, logger);
  const notifyDeps = {
    db,
    logger,
    sendEmail: createSmtpSender(env.SMTP_URL, env.EMAIL_FROM),
    webOrigin: env.WEB_ORIGIN,
  };
  const keyRing = parseKeyRing(env.ENCRYPTION_KEYS, env.ENCRYPTION_ACTIVE_KEY_VERSION);
  const crmDeps = {
    db,
    logger,
    crmFor: crmResolver({ secret: (row) => integrationSecret<{ serviceKey: string }>(keyRing, row) }),
  };
  const workers = [
    createWorker<IngestJob>(
      QUEUES.ingest,
      (data, job) =>
        processIngest(
          {
            db,
            producer,
            logger,
            fetchInboundEmail: messaging.fetchInboundEmail,
            providerHandlesKeywords: messaging.providerHandlesKeywords,
          },
          data.webhookEventId,
          { isLast: isLastAttempt(job) },
        ),
      opts,
    ),
    createWorker<DispatchJob>(
      QUEUES.dispatch,
      (data, job) => {
        if (!job.data.orgId) throw new FatalError("dispatch job without orgId");
        return processDispatch(
          {
            db,
            logger,
            adapterFor: messaging.adapterFor,
            statusCallbackUrl: messaging.statusCallbackUrl,
            notifyStaff: (o, id, a) => processStaffNotification(notifyDeps, o, id, a),
            crmSync: (o, id, a) => processCrmSync(crmDeps, o, id, a),
          },
          job.data.orgId,
          data.outboxId,
          { isLast: isLastAttempt(job) },
        );
      },
      opts,
    ),
    createWorker<AgentJob>(
      QUEUES.agent,
      (data, job) => {
        if (!job.data.orgId) throw new FatalError("agent job without orgId");
        return processAgent(
          { db, logger, producer, llm: agent.llm, calendars: agent.calendars },
          {
            orgId: job.data.orgId,
            conversationId: data.conversationId,
            trigger: data.trigger,
            isLast: isLastAttempt(job),
            traceId: job.data.trace?.traceparent?.split("-")[1],
          },
        );
      },
      { ...opts, concurrency: env.AGENT_CONCURRENCY },
    ),
    createWorker<ScheduledJob>(
      QUEUES.scheduler,
      (data, job) => {
        if (!job.data.orgId) throw new FatalError("scheduled job without orgId");
        return processScheduled({ db, producer, logger }, job.data.orgId, data.scheduledJobId);
      },
      opts,
    ),
    createWorker<{ at: string }>(
      QUEUES.heartbeat,
      async (data) => {
        logger.info({ at: data.at }, "heartbeat");
      },
      opts,
    ),
  ];
  const stopRelay = await startRelay({ db, producer, logger });
  const stopScheduler = startScheduler({ db, producer, logger });
  const stopReconciler = startReconciler({ db, calendars: agent.calendars, logger });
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
    await stopRelay();
    await stopScheduler();
    await stopReconciler();
    await Promise.allSettled(workers.map((w) => w.close()));
    await producer.close();
    await Promise.allSettled(queues.map((q) => q.close()));
    metrics.close();
    await Promise.allSettled([db.close(), connection.quit()]);
  };
  return { logger, queues, workers, stop };
}
