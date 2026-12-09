import { backoffWithJitter, RetryableError } from "@repo/shared";
import type { BackoffStrategy, DefaultJobOptions } from "bullmq";

/**
 * Queue names. Each queue has one processor in src/processors (added phase by phase).
 * Payloads are small and carry ids only; workers load current state from Postgres.
 */
export const QUEUES = {
  ingest: "ingest",
  agent: "agent",
  outboxRelay: "outbox-relay",
  dispatch: "dispatch",
  calendar: "calendar",
  crm: "crm",
  scheduler: "scheduler",
  /** Phase 1 only: proves the pipeline end to end (enqueue -> process -> retry -> DLQ). */
  heartbeat: "heartbeat",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/** Every job carries its tenant and trace context. */
export interface JobEnvelope<T> {
  orgId?: string;
  trace?: Record<string, string>;
  data: T;
}

export const MAX_ATTEMPTS = 8;

export const defaultJobOptions: DefaultJobOptions = {
  attempts: MAX_ATTEMPTS,
  backoff: { type: "jitter" },
  removeOnComplete: { age: 3600, count: 5000 },
  // Failed jobs are kept: they are the dead-letter queue the admin UI lists and replays.
  removeOnFail: false,
};

/**
 * Full-jitter exponential backoff (base 2 s, cap 10 min). A RetryableError may ask for a specific
 * delay (e.g. a provider's Retry-After), which wins.
 */
export const jitterBackoff: BackoffStrategy = (attemptsMade, _type, err) => {
  if (err instanceof RetryableError && err.retryAfterMs !== undefined) return err.retryAfterMs;
  return Math.max(250, backoffWithJitter(attemptsMade));
};
