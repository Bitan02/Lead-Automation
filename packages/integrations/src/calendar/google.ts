import { FatalError, RetryableError } from "../errors";
import { request, retryAfterMs, type Fetch } from "../http";
import type { CalendarAdapter, CalendarEvent, Interval } from "./types";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";

/**
 * Smallest scopes that cover what we do: read free/busy, and create/delete events on calendars the
 * user owns. openid + email identify the connected account in the UI.
 */
export const GOOGLE_CALENDAR_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.events.owned",
];

export class CalendarAuthError extends FatalError {
  constructor(message: string) {
    super(message);
    this.name = "CalendarAuthError";
  }
}

export interface GoogleOAuthClient {
  clientId: string;
  clientSecret: string;
}

export function googleAuthUrl(
  c: GoogleOAuthClient,
  a: { redirectUri: string; state: string; loginHint?: string },
): string {
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: a.redirectUri,
    response_type: "code",
    scope: GOOGLE_CALENDAR_SCOPES.join(" "),
    access_type: "offline",
    // Google only returns a refresh token on first consent; force it so reconnecting works.
    prompt: "consent",
    include_granted_scopes: "true",
    state: a.state,
  });
  if (a.loginHint) q.set("login_hint", a.loginHint);
  return `${GOOGLE_AUTH_URL}?${q}`;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

async function tokenRequest(f: Fetch, body: Record<string, string>): Promise<TokenResponse> {
  const res = await request(
    f,
    GOOGLE_TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    },
    { provider: "google-oauth", idempotent: true, allow: [400, 401] },
  );
  const json = (await res.json().catch(() => ({}))) as TokenResponse & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok) {
    if (json.error === "invalid_grant")
      throw new CalendarAuthError(
        `Google access was revoked or expired: ${json.error_description ?? ""}`.trim(),
      );
    throw new FatalError(
      `google-oauth ${res.status}: ${json.error ?? "error"} ${json.error_description ?? ""}`.trim(),
    );
  }
  return json;
}

/** Exchanges the authorization code from the OAuth callback. */
export async function exchangeGoogleCode(
  c: GoogleOAuthClient,
  a: { code: string; redirectUri: string },
  f: Fetch = fetch,
): Promise<{
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
  email?: string;
  scopes: string[];
}> {
  const t = await tokenRequest(f, {
    client_id: c.clientId,
    client_secret: c.clientSecret,
    code: a.code,
    grant_type: "authorization_code",
    redirect_uri: a.redirectUri,
  });
  if (!t.refresh_token)
    throw new FatalError(
      "Google returned no refresh token; remove the app's access in the Google account and connect again",
    );
  return {
    refreshToken: t.refresh_token,
    accessToken: t.access_token,
    expiresAt: Date.now() + t.expires_in * 1000,
    email: emailFromIdToken(t.id_token),
    scopes: (t.scope ?? "").split(" ").filter(Boolean),
  };
}

/** The id_token comes straight from Google's token endpoint over TLS, so its payload is read without re-verifying. */
function emailFromIdToken(idToken?: string): string | undefined {
  const part = idToken?.split(".")[1];
  if (!part) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { email?: string };
    return claims.email;
  } catch {
    return undefined;
  }
}

export async function revokeGoogleToken(token: string, f: Fetch = fetch): Promise<void> {
  await request(
    f,
    GOOGLE_REVOKE_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    },
    { provider: "google-oauth", idempotent: true, allow: [400] },
  );
}

export interface GoogleCalendarOptions extends GoogleOAuthClient {
  refreshToken: string;
  /** Google calendar id; "primary" is the connected account's main calendar. */
  calendarId: string;
  fetch?: Fetch;
  /** Called once when Google rejects the refresh token (access revoked, password change, expiry). */
  onAuthRevoked?: (err: CalendarAuthError) => Promise<void> | void;
}

/**
 * Google Calendar over plain fetch. Every call is idempotent (event ids are ours), so ambiguous
 * failures are plain retries. The calendarKey argument is our own key for the calendar; the
 * Google calendar id comes from the connection.
 */
export class GoogleCalendar implements CalendarAdapter {
  readonly name = "google";
  private access?: { token: string; expiresAt: number };
  private readonly f: Fetch;

  constructor(private readonly o: GoogleCalendarOptions) {
    this.f = o.fetch ?? fetch;
  }

  private async token(force = false): Promise<string> {
    if (!force && this.access && this.access.expiresAt - Date.now() > 60_000) return this.access.token;
    try {
      const t = await tokenRequest(this.f, {
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
        refresh_token: this.o.refreshToken,
        grant_type: "refresh_token",
      });
      this.access = { token: t.access_token, expiresAt: Date.now() + t.expires_in * 1000 };
      return t.access_token;
    } catch (err) {
      if (err instanceof CalendarAuthError) await this.o.onAuthRevoked?.(err);
      throw err;
    }
  }

  /** Authorized call; refreshes once on 401 and maps Google's rate-limit 403s to retries. */
  private async call(method: string, path: string, body?: unknown, allow: number[] = []): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await request(
        this.f,
        `${API}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${await this.token(attempt > 0)}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        { provider: "google-calendar", idempotent: true, allow: [401, 403, ...allow] },
      );
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 401) throw new CalendarAuthError("google-calendar 401 after refreshing the token");
      if (res.status === 403) {
        const text = await res.text();
        if (/rateLimitExceeded|userRateLimitExceeded/.test(text))
          throw new RetryableError(`google-calendar 403 rate limited`, {
            retryAfterMs: retryAfterMs(res) ?? 5_000,
          });
        throw new FatalError(`google-calendar 403: ${text.slice(0, 300)}`);
      }
      return res;
    }
  }

  private cal() {
    return encodeURIComponent(this.o.calendarId);
  }

  async freeBusy(_calendarKey: string, from: Date, to: Date): Promise<Interval[]> {
    const res = await this.call("POST", "/freeBusy", {
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      items: [{ id: this.o.calendarId }],
    });
    const json = (await res.json()) as {
      calendars?: Record<
        string,
        { busy?: Array<{ start: string; end: string }>; errors?: Array<{ reason: string }> }
      >;
    };
    const entry = json.calendars?.[this.o.calendarId] ?? Object.values(json.calendars ?? {})[0];
    if (!entry) throw new FatalError("google-calendar freeBusy returned no calendar");
    if (entry.errors?.length) {
      const reasons = entry.errors.map((e) => e.reason).join(", ");
      if (entry.errors.some((e) => e.reason === "internalError" || e.reason === "backendError"))
        throw new RetryableError(`google-calendar freeBusy: ${reasons}`);
      throw new FatalError(`google-calendar freeBusy: ${reasons}`);
    }
    return (entry.busy ?? []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
  }

  async createEvent(e: CalendarEvent): Promise<{ eventId: string }> {
    const res = await this.call(
      "POST",
      `/calendars/${this.cal()}/events?sendUpdates=${e.attendeeEmail ? "all" : "none"}`,
      {
        id: e.id,
        summary: e.title,
        description: e.description,
        start: { dateTime: e.start.toISOString() },
        end: { dateTime: e.end.toISOString() },
        attendees: e.attendeeEmail ? [{ email: e.attendeeEmail }] : undefined,
      },
      [409],
    );
    if (res.status === 409) {
      // Our own id already exists: a retry of this same booking (fine), or a deleted event that
      // still holds the id (Google keeps deleted events; the slot can't be rebooked under it).
      const existing = await this.findEvent(e.calendarKey, e.id);
      if (existing) return existing;
      throw new FatalError(
        "google-calendar: this time was booked and cancelled before for this conversation; offer another time",
      );
    }
    const json = (await res.json()) as { id: string };
    return { eventId: json.id };
  }

  async findEvent(_calendarKey: string, eventId: string): Promise<{ eventId: string } | null> {
    const res = await this.call(
      "GET",
      `/calendars/${this.cal()}/events/${encodeURIComponent(eventId)}`,
      undefined,
      [404, 410],
    );
    if (res.status === 404 || res.status === 410) return null;
    const json = (await res.json()) as { id: string; status?: string };
    return json.status === "cancelled" ? null : { eventId: json.id };
  }

  async cancelEvent(_calendarKey: string, eventId: string): Promise<void> {
    // 404 / 410: already gone, which is what we wanted.
    await this.call(
      "DELETE",
      `/calendars/${this.cal()}/events/${encodeURIComponent(eventId)}?sendUpdates=all`,
      undefined,
      [404, 410],
    );
  }
}
