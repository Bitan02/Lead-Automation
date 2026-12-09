import { createHash, createHmac, timingSafeEqual } from "node:crypto";

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Twilio X-Twilio-Signature for form POSTs: the full URL Twilio called (including query string),
 * followed by every POST param sorted by name (case-sensitive), name and value concatenated with
 * no delimiter; HMAC-SHA1 keyed by the auth token; base64.
 * https://www.twilio.com/docs/usage/security#validating-requests
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  return safeEqual(twilioSignature(authToken, url, params), signature);
}

export const SVIX_TOLERANCE_SECONDS = 5 * 60;

/**
 * Svix signatures (used by Resend webhooks). Signed content: `${id}.${timestamp}.${rawBody}`,
 * HMAC-SHA256 keyed by the base64 part of the `whsec_` secret. The header holds space-separated
 * `v1,<base64>` entries; any match passes. The timestamp must be within the tolerance window.
 * https://docs.svix.com/receiving/verifying-payloads/how-manual
 */
export function svixSignature(secret: string, id: string, timestamp: string, rawBody: string): string {
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`, "utf8").digest("base64");
}

export function verifySvixSignature(
  secret: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  rawBody: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > SVIX_TOLERANCE_SECONDS) return false;
  const expected = svixSignature(secret, id, timestamp, rawBody);
  return signature
    .split(" ")
    .map((part) => part.split(",", 2))
    .some(([version, sig]) => version === "v1" && sig !== undefined && safeEqual(sig, expected));
}

/** Generic HMAC-SHA256 over the raw body, header value `sha256=<hex>` (our lead-source webhooks). */
export function hmacSha256Hex(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

export function verifyHmacSha256(secret: string, rawBody: string, header: string | undefined): boolean {
  if (!header) return false;
  const given = header.startsWith("sha256=") ? header.slice(7) : header;
  return safeEqual(hmacSha256Hex(secret, rawBody), given.toLowerCase());
}

/** Constant-time comparison of a bearer token against the expected secret. */
export function verifyBearer(secret: string, header: string | undefined): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  // Hash both sides so lengths match and the comparison is constant-time.
  const a = createHash("sha256").update(header.slice(7)).digest("hex");
  const b = createHash("sha256").update(secret).digest("hex");
  return safeEqual(a, b);
}
