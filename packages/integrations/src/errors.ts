/**
 * The provider may or may not have accepted the message (timeout after the request was sent,
 * ambiguous 5xx). Retrying blindly could send it twice, so dispatch reconciles instead (ADR-0018).
 */
export class UnknownOutcomeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "UnknownOutcomeError";
  }
}

export { FatalError, RetryableError } from "@repo/shared";
