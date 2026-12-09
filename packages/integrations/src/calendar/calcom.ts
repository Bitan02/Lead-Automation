import { createHmac, timingSafeEqual } from "node:crypto";
import { FatalError, UnknownOutcomeError } from "../errors";
import { request, type Fetch } from "../http";
import type { CalendarAdapter, CalendarEvent, Interval } from "./types";

export const CALCOM_API = "https://api.cal.com/v2";

/**
 * Cal.com API v2 pins a version per endpoint family (verified against the docs 2026-12-09).
 * Sending the wrong one changes the request/response shapes.
 */
const V = {
  slots: "2024-09-04",
  bookings: "2026-02-25",
  listBookings: "2026-05-01",
  eventTypes: "2026-06-12",
} as const;

export const CALCOM_WEBHOOK_TRIGGERS = [
  "BOOKING_CREATED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
] as const;

interface Envelope<T> {
  status: "success" | "error";
  data: T;
  error?: { message?: string };
}

export interface CalcomBooking {
  id: number;
  uid: string;
  status: "cancelled" | "accepted" | "rejected" | "pending" | "awaiting_host";
  start: string;
  end: string;
  metadata?: Record<string, string>;
}

export interface CalcomOptions {
  apiKey: string;
  eventTypeId: number;
  fetch?: Fetch;
  baseUrl?: string;
}

async function call<T>(
  o: { apiKey: string; fetch?: Fetch; baseUrl?: string },
  method: string,
  path: string,
  a: { version?: string; body?: unknown; idempotent: boolean; allow?: number[] },
): Promise<{ status: number; json: Envelope<T> | undefined }> {
  const res = await request(
    o.fetch ?? fetch,
    `${o.baseUrl ?? CALCOM_API}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${o.apiKey}`,
        ...(a.version ? { "cal-api-version": a.version } : {}),
        ...(a.body ? { "content-type": "application/json" } : {}),
      },
      body: a.body ? JSON.stringify(a.body) : undefined,
    },
    { provider: "calcom", idempotent: a.idempotent, allow: a.allow },
  );
  const json = (await res.json().catch(() => undefined)) as Envelope<T> | undefined;
  return { status: res.status, json };
}

/** Validates an API key and returns the account (GET /v2/me). */
export async function calcomMe(o: { apiKey: string; fetch?: Fetch; baseUrl?: string }) {
  const r = await call<{ id: number; email: string; username: string | null; timeZone: string }>(
    o,
    "GET",
    "/me",
    { idempotent: true, allow: [401, 403] },
  );
  if (r.status === 401 || r.status === 403 || !r.json?.data)
    throw new FatalError("Cal.com rejected the API key");
  return r.json.data;
}

export async function calcomEventTypes(
  o: { apiKey: string; fetch?: Fetch; baseUrl?: string },
  username: string,
) {
  const r = await call<Array<{ id: number; title: string; slug: string; lengthInMinutes: number }>>(
    o,
    "GET",
    `/event-types?username=${encodeURIComponent(username)}`,
    {
      version: V.eventTypes,
      idempotent: true,
    },
  );
  return r.json?.data ?? [];
}

/** Registers our webhook for booking changes (POST /v2/webhooks). */
export async function calcomCreateWebhook(
  o: { apiKey: string; fetch?: Fetch; baseUrl?: string },
  a: { subscriberUrl: string; secret: string },
) {
  const r = await call<{ id: number }>(o, "POST", "/webhooks", {
    body: {
      subscriberUrl: a.subscriberUrl,
      triggers: CALCOM_WEBHOOK_TRIGGERS,
      active: true,
      secret: a.secret,
    },
    idempotent: false,
  });
  if (!r.json?.data?.id) throw new FatalError("Cal.com did not return a webhook id");
  return { webhookId: r.json.data.id };
}

export async function calcomDeleteWebhook(
  o: { apiKey: string; fetch?: Fetch; baseUrl?: string },
  webhookId: number,
) {
  await call(o, "DELETE", `/webhooks/${webhookId}`, { idempotent: true, allow: [404] });
}

/**
 * Cal.com signs webhooks with HMAC-SHA256 of the raw body in `X-Cal-Signature-256`. The docs show
 * hex for workflow webhooks and don't state the encoding for subscriptions, so hex and base64 are
 * both accepted.
 */
export function verifyCalcomSignature(secret: string, rawBody: string, header: string | undefined): boolean {
  if (!header) return false;
  const mac = createHmac("sha256", secret).update(rawBody).digest();
  const given = header.trim().replace(/^sha256=/, "");
  for (const candidate of [Buffer.from(given, "hex"), Buffer.from(given, "base64")]) {
    if (candidate.length === mac.length && timingSafeEqual(candidate, mac)) return true;
  }
  return false;
}

/**
 * Cal.com as the calendar: availability, buffers and notice live in the Cal.com event type, so
 * the agent offers Cal.com's own slots and books through Cal.com (which then emails the lead and
 * writes to the business's connected calendars).
 */
export class CalcomCalendar implements CalendarAdapter {
  readonly name = "calcom";
  constructor(private readonly o: CalcomOptions) {}

  async freeBusy(): Promise<Interval[]> {
    // Cal.com exposes bookable slots, not busy time; the agent uses availableSlots instead.
    throw new FatalError("calcom: use availableSlots");
  }

  async availableSlots(_calendarKey: string, from: Date, to: Date): Promise<Interval[]> {
    const q = new URLSearchParams({
      eventTypeId: String(this.o.eventTypeId),
      start: from.toISOString(),
      end: to.toISOString(),
      format: "range",
    });
    const r = await call<Record<string, Array<{ start: string; end?: string } | string>>>(
      this.o,
      "GET",
      `/slots?${q}`,
      { version: V.slots, idempotent: true },
    );
    const out: Interval[] = [];
    for (const items of Object.values(r.json?.data ?? {})) {
      for (const it of items) {
        const start = new Date(typeof it === "string" ? it : it.start);
        const end = typeof it === "string" || !it.end ? undefined : new Date(it.end);
        if (!Number.isNaN(start.getTime())) out.push({ start, end: end ?? start });
      }
    }
    return out
      .filter((x) => x.start >= from && x.start < to)
      .sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  /**
   * POST /v2/bookings has no idempotency key, so a timeout is an unknown outcome: the appointment
   * stays pending and the reconciler finds the booking by our id in its metadata.
   */
  async createEvent(e: CalendarEvent): Promise<{ eventId: string }> {
    const r = await call<CalcomBooking>(this.o, "POST", "/bookings", {
      version: V.bookings,
      idempotent: false,
      body: {
        start: e.start.toISOString(),
        eventTypeId: this.o.eventTypeId,
        lengthInMinutes: Math.round((e.end.getTime() - e.start.getTime()) / 60_000),
        attendee: {
          name: e.attendeeName ?? "Lead",
          timeZone: e.attendeeTimeZone ?? "UTC",
          ...(e.attendeeEmail ? { email: e.attendeeEmail } : {}),
          ...(e.attendeePhone ? { phoneNumber: e.attendeePhone } : {}),
        },
        metadata: { ourEventId: e.id },
      },
    });
    const b = r.json?.data;
    if (!b?.uid) throw new UnknownOutcomeError("calcom: booking response without uid");
    if (b.status === "rejected" || b.status === "cancelled")
      throw new FatalError(`calcom: booking ${b.status}`);
    return { eventId: b.uid };
  }

  async findEvent(
    _calendarKey: string,
    eventId: string,
    hint?: Interval,
  ): Promise<{ eventId: string } | null> {
    if (!hint) return null;
    const q = new URLSearchParams({
      eventTypeId: String(this.o.eventTypeId),
      afterStart: new Date(hint.start.getTime() - 60_000).toISOString(),
      beforeEnd: new Date(hint.end.getTime() + 60_000).toISOString(),
      limit: "100",
    });
    const r = await call<CalcomBooking[]>(this.o, "GET", `/bookings?${q}`, {
      version: V.listBookings,
      idempotent: true,
    });
    const hit = (r.json?.data ?? []).find(
      (b) => b.metadata?.ourEventId === eventId && b.status !== "cancelled" && b.status !== "rejected",
    );
    return hit ? { eventId: hit.uid } : null;
  }

  async cancelEvent(_calendarKey: string, uid: string): Promise<void> {
    const r = await call<CalcomBooking>(this.o, "POST", `/bookings/${encodeURIComponent(uid)}/cancel`, {
      version: V.bookings,
      idempotent: true,
      body: { cancellationReason: "Cancelled by the lead" },
      allow: [400, 404],
    });
    if (r.status === 404) return;
    if (r.status === 400) {
      // Already cancelled is fine; anything else is a real error.
      const g = await call<CalcomBooking>(this.o, "GET", `/bookings/${encodeURIComponent(uid)}`, {
        version: V.bookings,
        idempotent: true,
        allow: [404],
      });
      if (g.status === 404 || g.json?.data?.status === "cancelled") return;
      throw new FatalError(
        `calcom: cannot cancel booking ${uid}: ${r.json?.error?.message ?? "bad request"}`,
      );
    }
  }
}
