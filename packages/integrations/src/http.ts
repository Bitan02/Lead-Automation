import { FatalError, RetryableError, UnknownOutcomeError } from "./errors";

export type Fetch = typeof fetch;

/** Connection errors that happen before any byte reaches the provider: safe to retry. */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "CERT_HAS_EXPIRED",
]);

export function retryAfterMs(res: Response): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.min(secs * 1000, 10 * 60_000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 10 * 60_000)) : undefined;
}

/**
 * fetch with a timeout, classifying failures into our three error kinds. `idempotent` requests
 * (the provider dedupes by key) turn every ambiguous failure into a plain retry.
 */
export async function request(
  fetchImpl: Fetch,
  url: string,
  init: RequestInit,
  opts: {
    provider: string;
    timeoutMs?: number;
    idempotent: boolean;
    /** Statuses returned to the caller instead of thrown (e.g. 404 or 410 meaning "already gone"). */
    allow?: number[];
  },
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code;
    const msg = `${opts.provider}: ${(err as Error).message}${code ? ` (${code})` : ""}`;
    if (opts.idempotent || (code && NOT_SENT_CODES.has(code))) throw new RetryableError(msg, { cause: err });
    // Timeout or reset mid-request: the provider may have accepted it.
    throw new UnknownOutcomeError(msg, { cause: err });
  }
  if (res.ok || opts.allow?.includes(res.status)) return res;

  const body = await res.text().catch(() => "");
  const detail = `${opts.provider} ${res.status}: ${body.slice(0, 300)}`;
  if (res.status === 429 || res.status === 503)
    throw new RetryableError(detail, { retryAfterMs: retryAfterMs(res) });
  if (res.status === 409 && opts.idempotent) throw new RetryableError(detail, { retryAfterMs: 1_000 }); // concurrent same-key request
  if (res.status >= 500) {
    if (opts.idempotent) throw new RetryableError(detail);
    throw new UnknownOutcomeError(detail);
  }
  throw new FatalError(detail);
}
