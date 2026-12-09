import { describe, expect, it, vi } from "vitest";
import { CalendarAuthError, exchangeGoogleCode, GoogleCalendar, googleAuthUrl } from "../calendar/google";
import { FatalError, RetryableError } from "../errors";

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake Google: routes by method + path; records every call. */
function fakeGoogle(routes: Record<string, Handler | Handler[]>) {
  const calls: Array<{ method: string; path: string; body?: string; auth?: string }> = [];
  const f = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const key = `${method} ${url.host}${url.pathname}`;
    calls.push({
      method,
      path: `${url.host}${url.pathname}${url.search}`,
      body: init.body ? String(init.body) : undefined,
      auth: (init.headers as Record<string, string>)?.authorization,
    });
    const r = routes[key];
    if (!r) throw new Error(`unexpected ${key}`);
    const h = Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0]!) : r;
    return h(url, init);
  });
  return { f: f as unknown as typeof fetch, calls };
}

const TOKEN = "POST oauth2.googleapis.com/token";
const token =
  (n = 1) =>
  () =>
    json({ access_token: `at-${n}`, expires_in: 3600, token_type: "Bearer" });
const cal = (f: typeof fetch, onAuthRevoked?: () => void) =>
  new GoogleCalendar({
    clientId: "cid",
    clientSecret: "secret",
    refreshToken: "rt",
    calendarId: "primary",
    fetch: f,
    onAuthRevoked,
  });

describe("Google OAuth", () => {
  it("builds a consent URL for offline access with the smallest calendar scopes", () => {
    const u = new URL(
      googleAuthUrl(
        { clientId: "cid", clientSecret: "x" },
        { redirectUri: "http://localhost:3000/v1/integrations/google/callback", state: "st" },
      ),
    );
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: "cid",
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      state: "st",
    });
    expect(u.searchParams.get("scope")).toBe(
      "openid email https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.events.owned",
    );
  });

  it("exchanges the code and reads the account email from the id token", async () => {
    const idToken = `x.${Buffer.from(JSON.stringify({ email: "owner@acme.test" })).toString("base64url")}.y`;
    const { f, calls } = fakeGoogle({
      [TOKEN]: () =>
        json({
          access_token: "at",
          expires_in: 3600,
          refresh_token: "rt",
          scope: "openid email",
          id_token: idToken,
        }),
    });
    const r = await exchangeGoogleCode(
      { clientId: "cid", clientSecret: "secret" },
      { code: "c0de", redirectUri: "http://x/cb" },
      f,
    );
    expect(r).toMatchObject({ refreshToken: "rt", email: "owner@acme.test" });
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({
      client_id: "cid",
      client_secret: "secret",
      code: "c0de",
      grant_type: "authorization_code",
      redirect_uri: "http://x/cb",
    });
  });

  it("refuses a connection without a refresh token", async () => {
    const { f } = fakeGoogle({ [TOKEN]: () => json({ access_token: "at", expires_in: 3600 }) });
    await expect(
      exchangeGoogleCode({ clientId: "c", clientSecret: "s" }, { code: "x", redirectUri: "r" }, f),
    ).rejects.toBeInstanceOf(FatalError);
  });
});

describe("GoogleCalendar", () => {
  it("reads busy intervals, reusing the access token", async () => {
    const { f, calls } = fakeGoogle({
      [TOKEN]: token(),
      "POST www.googleapis.com/calendar/v3/freeBusy": () =>
        json({
          calendars: { primary: { busy: [{ start: "2026-12-15T15:00:00Z", end: "2026-12-15T16:00:00Z" }] } },
        }),
    });
    const c = cal(f);
    const from = new Date("2026-12-15T00:00:00Z");
    const to = new Date("2026-12-16T00:00:00Z");
    expect(await c.freeBusy("k", from, to)).toEqual([
      { start: new Date("2026-12-15T15:00:00Z"), end: new Date("2026-12-15T16:00:00Z") },
    ]);
    await c.freeBusy("k", from, to);
    expect(calls.filter((x) => x.path.includes("token"))).toHaveLength(1);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      items: [{ id: "primary" }],
    });
    expect(calls[1]!.auth).toBe("Bearer at-1");
  });

  it("creates the event with our id and invites the lead only when there is an email", async () => {
    const { f, calls } = fakeGoogle({
      [TOKEN]: token(),
      "POST www.googleapis.com/calendar/v3/calendars/primary/events": () => json({ id: "abc123" }),
    });
    const e = {
      id: "abc123",
      calendarKey: "k",
      start: new Date("2026-12-15T15:00:00Z"),
      end: new Date("2026-12-15T15:30:00Z"),
      title: "Consult",
    };
    expect(await cal(f).createEvent({ ...e, attendeeEmail: "ana@x.test" })).toEqual({ eventId: "abc123" });
    expect(calls[1]!.path).toContain("sendUpdates=all");
    expect(JSON.parse(calls[1]!.body!)).toMatchObject({
      id: "abc123",
      summary: "Consult",
      start: { dateTime: "2026-12-15T15:00:00.000Z" },
      attendees: [{ email: "ana@x.test" }],
    });
    await cal(f).createEvent(e);
    expect(calls.at(-1)!.path).toContain("sendUpdates=none");
  });

  it("treats a duplicate id as success when the event is ours and live, and refuses a deleted one", async () => {
    const ev = "POST www.googleapis.com/calendar/v3/calendars/primary/events";
    const get = "GET www.googleapis.com/calendar/v3/calendars/primary/events/abc123";
    const e = { id: "abc123", calendarKey: "k", start: new Date(), end: new Date(), title: "t" };
    const live = fakeGoogle({
      [TOKEN]: token(),
      [ev]: () => json({ error: { code: 409 } }, 409),
      [get]: () => json({ id: "abc123", status: "confirmed" }),
    });
    expect(await cal(live.f).createEvent(e)).toEqual({ eventId: "abc123" });
    const gone = fakeGoogle({
      [TOKEN]: token(),
      [ev]: () => json({}, 409),
      [get]: () => json({ id: "abc123", status: "cancelled" }),
    });
    await expect(cal(gone.f).createEvent(e)).rejects.toBeInstanceOf(FatalError);
  });

  it("findEvent: missing or cancelled is null; cancelEvent tolerates already-deleted", async () => {
    const base = "www.googleapis.com/calendar/v3/calendars/primary/events/e1";
    const { f } = fakeGoogle({
      [TOKEN]: token(),
      [`GET ${base}`]: [
        () => json({}, 404),
        () => json({ id: "e1", status: "cancelled" }),
        () => json({ id: "e1", status: "confirmed" }),
      ],
      [`DELETE ${base}`]: () => json({}, 410),
    });
    const c = cal(f);
    expect(await c.findEvent("k", "e1")).toBeNull();
    expect(await c.findEvent("k", "e1")).toBeNull();
    expect(await c.findEvent("k", "e1")).toEqual({ eventId: "e1" });
    await expect(c.cancelEvent("k", "e1")).resolves.toBeUndefined();
  });

  it("refreshes once on 401, retries rate limits, and reports revoked access", async () => {
    const fb = "POST www.googleapis.com/calendar/v3/freeBusy";
    const ok = () => json({ calendars: { primary: { busy: [] } } });
    const a = fakeGoogle({ [TOKEN]: [token(1), token(2)], [fb]: [() => json({}, 401), ok] });
    expect(await cal(a.f).freeBusy("k", new Date(), new Date())).toEqual([]);
    expect(a.calls.filter((x) => x.path.includes("token"))).toHaveLength(2);

    const b = fakeGoogle({
      [TOKEN]: token(),
      [fb]: () => json({ error: { errors: [{ reason: "rateLimitExceeded" }] } }, 403),
    });
    await expect(cal(b.f).freeBusy("k", new Date(), new Date())).rejects.toBeInstanceOf(RetryableError);
    const c = fakeGoogle({ [TOKEN]: token(), [fb]: () => json({}, 503) });
    await expect(cal(c.f).freeBusy("k", new Date(), new Date())).rejects.toBeInstanceOf(RetryableError);

    const revoked = vi.fn();
    const d = fakeGoogle({
      [TOKEN]: () =>
        json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400),
    });
    await expect(cal(d.f, revoked).freeBusy("k", new Date(), new Date())).rejects.toBeInstanceOf(
      CalendarAuthError,
    );
    expect(revoked).toHaveBeenCalledOnce();
  });
});
