import { withSpan } from "@repo/observability";
import { FatalError, runWithContext } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";
import { UnrecoverableError, type Job } from "bullmq";
import type { JobEnvelope } from "@repo/queue";

export type Handler<T, R = unknown> = (data: T, job: Job<JobEnvelope<T>>) => Promise<R>;

/**
 * Wraps a job handler with: correlation ids in every log line, a trace span continuing the
 * producer's trace, and error classification (FatalError skips retries and goes straight to the
 * failed set, i.e. the dead-letter queue).
 */
export function wrapProcessor<T, R>(queue: string, logger: Logger, handler: Handler<T, R>) {
  return async (job: Job<JobEnvelope<T>>): Promise<R> =>
    runWithContext({ jobId: `${queue}:${job.id}`, orgId: job.data.orgId }, () =>
      withSpan(
        `job ${queue}`,
        {
          "job.queue": queue,
          "job.id": job.id,
          "job.attempt": job.attemptsMade + 1,
          "org.id": job.data.orgId,
        },
        async () => {
          const started = Date.now();
          try {
            const result = await handler(job.data.data, job);
            logger.debug({ queue, ms: Date.now() - started }, "job completed");
            return result;
          } catch (err) {
            const fatal = err instanceof FatalError;
            logger.warn(
              {
                queue,
                attempt: job.attemptsMade + 1,
                fatal,
                err: { name: (err as Error).name, message: (err as Error).message },
              },
              fatal ? "job failed permanently" : "job failed, will retry",
            );
            if (fatal) throw new UnrecoverableError((err as Error).message);
            throw err;
          }
        },
        job.data.trace,
      ),
    );
}
