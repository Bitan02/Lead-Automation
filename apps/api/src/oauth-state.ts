import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * OAuth `state`: signed (HMAC-SHA256) and short-lived, carrying who started the flow and a nonce
 * that must match a cookie set on the same browser. The cookie binding stops "login CSRF" style
 * attacks where someone sends a victim their own half-finished consent link.
 */
export interface OAuthState {
  orgId: string;
  userId: string;
  nonce: string;
  exp: number;
}

export const OAUTH_STATE_TTL_MS = 10 * 60_000;

export function newNonce(): string {
  return randomBytes(18).toString("base64url");
}

export function signState(secret: string, s: OAuthState): string {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyState(secret: string, token: string, now = Date.now()): OAuthState | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthState;
    if (typeof s.exp !== "number" || s.exp < now) return null;
    return s;
  } catch {
    return null;
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}
