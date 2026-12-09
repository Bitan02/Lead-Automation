import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CalcomCalendar, calcomMe, verifyCalcomSignature } from "../calendar/calcom";
import { FatalError, UnknownOutcomeError } from "../errors";

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

function fake(handler: (c: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const c: Call = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, fetch: f };
}

const ok = (data: unknown) => Response.json({ status: "success", data });

describe("CalcomCalendar", () => {
  it("reads slots with the slots API version, as ranges, sorted", async () => {
    const f = fake(() =>
      ok({
        "2026-12-16": [{ start: "2026-12-16T15:00:00.000Z", end: "2026-12-16T15:30:00.000Z" }],
        "2026-12-15": [{ start: "2026-12-15T15:00:00.000Z", end: "2026-12-15T15:30:00.000Z" }],
      }),
    );
    const cal = new CalcomCalendar({ apiKey: "cal_live_x", eventTypeId: 7, fetch: f.fetch });
    const slots = await cal.availableSlots(
      "k",
      new Date("2026-12-14T00:00:00Z"),
      new Date("2026-12-20T00:00:00Z"),
    );
    expect(slots.map((s) => s.start.toISOString())).toEqual([
      "2026-12-15T15:00:00.000Z",
      "2026-12-16T15:00:00.000Z",
    ]);
    expect(slots[0]!.end.toISOString()).toBe("2026-12-15T15:30:00.000Z");
    const c = f.calls[0]!;
    expect(c.url.pathname).toBe("/v2/slots");
    expect(c.url.searchParams.get("eventTypeId")).toBe("7");
    expect(c.url.searchParams.get("format")).toBe("range");
    expect(c.headers["cal-api-version"]).toBe("2024-09-04");
    expect(c.headers.authorization).toBe("Bearer cal_live_x");
  });

  it("books with our id in metadata and the attendee's zone; returns the Cal.com uid", async () => {
    const f = fake(() => ok({ id: 1, uid: "bk_123", status: "accepted", start: "", end: "" }));
    const cal = new CalcomCalendar({ apiKey: "k", eventTypeId: 7, fetch: f.fetch });
    const r = await cal.createEvent({
      id: "abc",
      calendarKey: "k",
      start: new Date("2026-12-15T15:00:00Z"),
      end: new Date("2026-12-15T15:30:00Z"),
      title: "t",
      attendeeName: "Dana",
      attendeePhone: "+15125550100",
      attendeeTimeZone: "America/Chicago",
    });
    expect(r).toEqual({ eventId: "bk_123" });
    const c = f.calls[0]!;
    expect(c.headers["cal-api-version"]).toBe("2026-02-25");
    expect(c.body).toMatchObject({
      start: "2026-12-15T15:00:00.000Z",
      eventTypeId: 7,
      lengthInMinutes: 30,
      attendee: { name: "Dana", timeZone: "America/Chicago", phoneNumber: "+15125550100" },
      metadata: { ourEventId: "abc" },
    });
    expect((c.body!.attendee as Record<string, unknown>).email).toBeUndefined();
  });

  it("a booking timeout is an unknown outcome (no idempotency key at Cal.com)", async () => {
    const f = fake(() => new Response("bad gateway", { status: 502 }));
    const cal = new CalcomCalendar({ apiKey: "k", eventTypeId: 7, fetch: f.fetch });
    const e = {
      id: "a",
      calendarKey: "k",
      start: new Date(),
      end: new Date(Date.now() + 1800e3),
      title: "t",
    };
    await expect(cal.createEvent(e)).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(f.calls).toHaveLength(1); // never retried blindly
  });

  it("finds our booking by metadata in the hinted window, ignoring cancelled ones", async () => {
    const f = fake(() =>
      ok([
        { uid: "old", status: "cancelled", metadata: { ourEventId: "abc" } },
        { uid: "other", status: "accepted", metadata: { ourEventId: "zzz" } },
        { uid: "mine", status: "accepted", metadata: { ourEventId: "abc" } },
      ]),
    );
    const cal = new CalcomCalendar({ apiKey: "k", eventTypeId: 7, fetch: f.fetch });
    const hint = { start: new Date("2026-12-15T15:00:00Z"), end: new Date("2026-12-15T15:30:00Z") };
    expect(await cal.findEvent("k", "abc", hint)).toEqual({ eventId: "mine" });
    expect(f.calls[0]!.headers["cal-api-version"]).toBe("2026-05-01");
    expect(f.calls[0]!.url.searchParams.get("afterStart")).toBe("2026-12-15T14:59:00.000Z");
    expect(await cal.findEvent("k", "abc")).toBeNull(); // no window, no search
  });

  it("cancelling an already-cancelled or missing booking is done", async () => {
    let n = 0;
    const f = fake((c) => {
      if (c.url.pathname.endsWith("/cancel"))
        return n++ === 0
          ? Response.json({}, { status: 404 })
          : Response.json({ status: "error", error: { message: "already cancelled" } }, { status: 400 });
      return ok({ uid: "x", status: "cancelled" });
    });
    const cal = new CalcomCalendar({ apiKey: "k", eventTypeId: 7, fetch: f.fetch });
    await cal.cancelEvent("k", "gone");
    await cal.cancelEvent("k", "x");
    expect(f.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v2/bookings/gone/cancel",
      "POST /v2/bookings/x/cancel",
      "GET /v2/bookings/x",
    ]);
  });

  it("rejects a bad API key as fatal", async () => {
    const f = fake(() => Response.json({ status: "error" }, { status: 401 }));
    await expect(calcomMe({ apiKey: "bad", fetch: f.fetch })).rejects.toBeInstanceOf(FatalError);
  });
});

describe("verifyCalcomSignature", () => {
  const body = '{"triggerEvent":"BOOKING_CREATED"}';
  const mac = createHmac("sha256", "s3cret").update(body).digest();
  const hex = mac.toString("hex");
  const b64 = mac.toString("base64");
  it("accepts hex or base64, rejects anything else", () => {
    expect(verifyCalcomSignature("s3cret", body, hex)).toBe(true);
    expect(verifyCalcomSignature("s3cret", body, b64)).toBe(true);
    expect(verifyCalcomSignature("s3cret", body + " ", hex)).toBe(false);
    expect(verifyCalcomSignature("other", body, hex)).toBe(false);
    expect(verifyCalcomSignature("s3cret", body, undefined)).toBe(false);
  });
});
