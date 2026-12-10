import { RetryableError } from "@repo/shared";
import type { LlmProvider, LlmRequest, LlmResponse } from "./types";

/**
 * Retries temporary provider failures (429, 503, network) inside the call, a couple of times with
 * short backoff. The queue would retry the whole turn too, but only after seconds of job backoff,
 * which eats into the 60-second reply promise. Waits honour retry-after up to `maxWaitMs`; a longer
 * requested wait is left to the queue.
 */
export class RetryingLlm implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly opts: {
      /** Called before each retry (for logging). */
      onRetry?: (info: { attempt: number; waitMs: number; error: string }) => void;
      retries?: number;
      baseMs?: number;
      maxWaitMs?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  get name() {
    return this.inner.name;
  }
  get model() {
    return this.inner.model;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const retries = this.opts.retries ?? 2;
    const base = this.opts.baseMs ?? 1000;
    const maxWait = this.opts.maxWaitMs ?? 5000;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.inner.complete(req);
      } catch (err) {
        if (!(err instanceof RetryableError) || attempt >= retries) throw err;
        const backoff = base * 3 ** attempt * (0.75 + Math.random() * 0.5);
        const wait = err.retryAfterMs ?? backoff;
        if (wait > maxWait) throw err;
        this.opts.onRetry?.({
          attempt: attempt + 1,
          waitMs: Math.round(wait),
          error: err.message.slice(0, 200),
        });
        await sleep(wait);
      }
    }
  }
}
