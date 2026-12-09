import { injectTraceContext } from "@repo/observability";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { AgentJob, AgentTrigger, DispatchJob, IngestJob, ScheduledJob } from "./payloads";
import { defaultJobOptions, QUEUES, type JobEnvelope, type QueueName } from "./queues";

/** Quiet period that merges a burst of inbound messages into one agent run (ADR-0006). */
export const AGENT_DEBOUNCE_MS = 3_000;

/**
 * Typed enqueue helpers shared by the API and the worker. Every job id is deterministic, so
 * enqueueing the same thing twice is a no-op (idempotent producers).
 */
export class Producer {
  private readonly queues = new Map<QueueName, Queue>();

  constructor(private readonly connection: Redis) {}

  queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection, defaultJobOptions });
      this.queues.set(name, q);
    }
    return q;
  }

  private envelope<T>(data: T, orgId?: string): JobEnvelope<T> {
    return { orgId, trace: injectTraceContext(), data };
  }

  /** jobId = webhook event id: a redelivered webhook never creates a second job. */
  async ingest(webhookEventId: string, opts: { replay?: string } = {}) {
    const jobId = opts.replay ? `replay-${webhookEventId}-${opts.replay}` : webhookEventId;
    await this.queue(QUEUES.ingest).add("ingest", this.envelope<IngestJob>({ webhookEventId }), { jobId });
  }

  /**
   * Debounced per conversation: while a run is pending, more triggers only push it back
   * (BullMQ deduplication with extend + replace).
   */
  async agent(orgId: string, conversationId: string, trigger: AgentTrigger, delayMs = AGENT_DEBOUNCE_MS) {
    await this.queue(QUEUES.agent).add("agent", this.envelope<AgentJob>({ conversationId, trigger }, orgId), {
      delay: delayMs,
      deduplication: { id: `conv-${conversationId}`, ttl: delayMs, extend: true, replace: true },
    });
  }

  /** jobId = outbox id: the relay can safely re-enqueue after a crash. */
  async dispatch(orgId: string, outboxId: string) {
    await this.queue(QUEUES.dispatch).add("dispatch", this.envelope<DispatchJob>({ outboxId }, orgId), {
      jobId: outboxId,
    });
  }

  /**
   * jobId = row id + run time: the sweeper can re-enqueue a row without running it twice, and a
   * row moved to a later time (e.g. waiting out quiet hours) gets a fresh job.
   */
  async scheduled(orgId: string, scheduledJobId: string, runAt: Date) {
    await this.queue(QUEUES.scheduler).add(
      "scheduled",
      this.envelope<ScheduledJob>({ scheduledJobId }, orgId),
      {
        jobId: `sched-${scheduledJobId}-${runAt.getTime()}`,
      },
    );
  }

  async close() {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}
