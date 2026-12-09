/**
 * Job error classification. Workers retry `RetryableError` (and unknown errors) with backoff;
 * `FatalError` goes straight to the dead-letter queue because retrying cannot help.
 */
export class RetryableError extends Error {
  constructor(message: string, options?: { cause?: unknown; retryAfterMs?: number }) {
    super(message, { cause: options?.cause });
    this.name = "RetryableError";
    this.retryAfterMs = options?.retryAfterMs;
  }
  readonly retryAfterMs: number | undefined;
}

export class FatalError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "FatalError";
  }
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

/** Full-jitter exponential backoff (AWS architecture blog): random(0, min(cap, base * 2^attempt)). */
export function backoffWithJitter(
  attempt: number,
  baseMs = 2_000,
  capMs = 600_000,
  rand = Math.random,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(rand() * ceiling);
}
