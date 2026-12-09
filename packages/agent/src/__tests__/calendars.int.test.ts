import { createDatabase, eq, schema as s, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import { RetryableError } from "@repo/shared";
import { encryptSecret, generateKey, parseKeyRing } from "@repo/shared/crypto";
import { createLogger } from "@repo/shared/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCalendarResolver } from "../calendars";
import { MockLlm } from "../llm/mock";
import { runAgentTurn, type AgentDeps } from "../runner";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let integrationId: string;
const keyRing = parseKeyRing(`1:${generateKey()}`, 1);
const logger = createLogger({ name: "t", level: "silent" });
const NOW = new Date("2026-12-14T16:00:00Z"); // Monday 10:00 Chicago
let n = 0;

/** Fake Google Calendar: busy list, events by id, programmable failures. */
/** Fake Cal.com: bookable starts (30 min) and bookings. */
const calcom = {
  open: new Set<string>(),
  /** Simulate a gateway timeout on create: "after" = booking made anyway, "before" = not made. */
  failCreate: null as null | "before" | "after",
  bookings: [] as Array<{
    uid: string;
    start: string;
    status: string;
    metadata: Record<string, string>;
    attendee: Record<string, unknown>;
  }>,
  handle(url: URL, init: RequestInit): Response {
    const ok = (data: unknown) => Response.json({ status: "success", data });
    if (url.pathname === "/v2/slots") {
      const from = Date.parse(url.searchParams.get("start")!);
      const to = Date.parse(url.searchParams.get("end")!);
      const days: Record<string, Array<{ start: string; end: string }>> = {};
      for (const iso of [...calcom.open].sort()) {
        const at = Date.parse(iso);
        if (at < from || at >= to) continue;
        (days[iso.slice(0, 10)] ??= []).push({ start: iso, end: new Date(at + 30 * 60_000).toISOString() });
      }
      return ok(days);
    }
    if (url.pathname === "/v2/bookings" && init.method === "POST") {
      const b = JSON.parse(String(init.body)) as {
        start: string;
        metadata: Record<string, string>;
        attendee: Record<string, unknown>;
      };
      if (calcom.failCreate === "before") return new Response("gateway timeout", { status: 504 });
      if (!calcom.open.delete(b.start))
        return Response.json({ status: "error", error: { message: "slot unavailable" } }, { status: 400 });
      const uid = `bk_${calcom.bookings.length + 1}`;
      calcom.bookings.push({
        uid,
        start: b.start,
        status: "accepted",
        metadata: b.metadata,
        attendee: b.attendee,
      });
      if (calcom.failCreate === "after") return new Response("gateway timeout", { status: 504 });
      return ok({ id: calcom.bookings.length, uid, status: "accepted", start: b.start, end: "" });
    }
    if (url.pathname === "/v2/bookings") return ok(calcom.bookings);
    throw new Error(`unexpected cal.com ${init.method ?? "GET"} ${url}`);
  },
};

interface FakeGoogle {
  events: Map<string, { start: string; end: string; status: string }>;
  failFreeBusy: number;
  revoked: boolean;
  calls: string[];
  fetch: typeof fetch;
}
const google: FakeGoogle = {
  events: new Map<string, { start: string; end: string; status: string }>(),
  failFreeBusy: 0,
  revoked: false,
  calls: [] as string[],
  fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "api.cal.com") return calcom.handle(url, init);
    const method = init.method ?? "GET";
    google.calls.push(`${method} ${url.pathname}`);
    if (url.pathname === "/token") {
      return google.revoked
        ? Response.json(
            { error: "invalid_grant", error_description: "Token has been expired or revoked." },
            { status: 400 },
          )
        : Response.json({ access_token: "at", expires_in: 3600 });
    }
    if (url.pathname.endsWith("/freeBusy")) {
      if (google.failFreeBusy-- > 0) return new Response("unavailable", { status: 503 });
      const q = JSON.parse(String(init.body)) as { timeMin: string; timeMax: string };
      const busy = [...google.events.values()]
        .filter(
          (e) =>
            e.status !== "cancelled" &&
            Date.parse(e.start) < Date.parse(q.timeMax) &&
            Date.parse(e.end) > Date.parse(q.timeMin),
        )
        .map((e) => ({ start: e.start, end: e.end }));
      return Response.json({ calendars: { primary: { busy } } });
    }
    const m = url.pathname.match(/\/calendars\/primary\/events(?:\/([^/]+))?$/);
    if (m && method === "POST") {
      const body = JSON.parse(String(init.body)) as {
        id: string;
        start: { dateTime: string };
        end: { dateTime: string };
      };
      if (google.events.has(body.id)) return Response.json({ error: { code: 409 } }, { status: 409 });
      google.events.set(body.id, { start: body.start.dateTime, end: body.end.dateTime, status: "confirmed" });
      return Response.json({ id: body.id });
    }
    if (m?.[1] && method === "GET") {
      const e = google.events.get(m[1]);
      return e ? Response.json({ id: m[1], status: e.status }) : Response.json({}, { status: 404 });
    }
    if (m?.[1] && method === "DELETE") {
      const e = google.events.get(m[1]);
      if (e) e.status = "cancelled";
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch,
};

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "gcal",
    name: "Acme Realty",
    ownerEmail: "o@gcal.test",
    smsNumber: "+15125550100",
  }));
  // Turn the seeded mock calendar into a Google connection, as the OAuth callback does.
  const [row] = await m((tx) =>
    tx
      .select()
      .from(s.integrations)
      .where(eq(s.integrations.organizationId, orgId))
      .then((r) => r.filter((x) => x.kind === "calendar")),
  );
  integrationId = row!.id;
  const enc = encryptSecret(keyRing, JSON.stringify({ refreshToken: "rt" }), `integration:${integrationId}`);
  await m((tx) =>
    tx
      .update(s.integrations)
      .set({
        provider: "google",
        status: "connected",
        config: { calendarId: "primary", calendarKey: `google:${integrationId}:primary` },
        secretCiphertext: enc.ciphertext,
        dekCiphertext: enc.wrappedDek,
        keyVersion: enc.keyVersion,
      })
      .where(eq(s.integrations.id, integrationId)),
  );
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

const newResolver = () =>
  createCalendarResolver({
    keyRing,
    google: { clientId: "cid", clientSecret: "secret" },
    fetch: google.fetch,
    onAuthRevoked: async (id) => {
      await db.withSystem((tx) =>
        tx.update(s.integrations).set({ status: "error" }).where(eq(s.integrations.id, id)),
      );
    },
  });
let resolver = newResolver();
const deps = (): AgentDeps => ({ db, llm: new MockLlm(), calendars: resolver, logger, now: () => NOW });

async function qualifiedConversation(message: string) {
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({
        organizationId: orgId,
        phone: `+1512555${String(6000 + ++n).padStart(4, "0")}`,
        email: `lead${n}@x.test`,
        fields: { intent: "buy", area: "Austin", budget_usd: 500000, timeline: "0-3 months" },
      })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms", state: "QUALIFIED" })
      .returning(),
  );
  await say(conv!.id, message);
  return { convId: conv!.id, leadId: lead!.id };
}

async function say(conversationId: string, body: string) {
  await m((tx) =>
    tx.insert(s.messages).values({
      organizationId: orgId,
      conversationId,
      direction: "in",
      channel: "sms",
      author: "lead",
      body,
      providerId: `p-${++n}`,
      status: "received",
      createdAt: new Date(NOW.getTime() - 30_000),
    }),
  );
}

const run = (convId: string, extra: { isLastAttempt?: boolean } = {}) =>
  runAgentTurn(deps(), { orgId, conversationId: convId, trigger: "inbound", ...extra });
const offered = async (convId: string) =>
  (await m((tx) => tx.select().from(s.conversations).where(eq(s.conversations.id, convId))))[0]!.offeredSlots;

describe("agent on a Google calendar", () => {
  it("offers times around Google busy blocks and books an event with our id", async () => {
    google.events.set("someone-else", {
      start: "2026-12-15T15:00:00Z",
      end: "2026-12-15T16:00:00Z",
      status: "confirmed",
    }); // Tue 9-10 Chicago
    const { convId, leadId } = await qualifiedConversation("when can we talk?");
    await run(convId);
    expect((await offered(convId)).map((o) => o.label)).toEqual([
      "Mon Dec 14, 12:00 PM CST",
      "Tue Dec 15, 10:00 AM CST",
      "Wed Dec 16, 9:00 AM CST",
    ]);

    await say(convId, "the second one");
    const r = await run(convId);
    expect(r.stateAfter).toBe("BOOKED");
    const [appt] = await m((tx) => tx.select().from(s.appointments).where(eq(s.appointments.leadId, leadId)));
    expect(appt).toMatchObject({
      status: "confirmed",
      calendarKey: `google:${integrationId}:primary`,
      startsAt: new Date("2026-12-15T16:00:00Z"),
    });
    expect(appt!.providerEventId).toMatch(/^[0-9a-f]{32}$/); // valid Google client id (base32hex subset)
    expect(google.events.get(appt!.providerEventId!)).toMatchObject({
      start: "2026-12-15T16:00:00.000Z",
      status: "confirmed",
    });
  });

  it("a transient Google failure retries the whole turn instead of telling the lead", async () => {
    const { convId } = await qualifiedConversation("can we set up a call?");
    google.failFreeBusy = 1;
    await expect(run(convId)).rejects.toBeInstanceOf(RetryableError);
    const r = await run(convId);
    expect(r.outcome).toBe("replied");
    expect(await offered(convId)).toHaveLength(3);
  });

  it("revoked access marks the connection as needing reconnection and the agent stops using it", async () => {
    resolver = newResolver(); // fresh adapter, no cached access token
    google.revoked = true;
    try {
      const { convId } = await qualifiedConversation("any times this week?");
      const r = await run(convId);
      expect(r.toolCalls).toEqual([{ name: "get_available_slots", status: "error" }]);
      const [row] = await m((tx) =>
        tx.select().from(s.integrations).where(eq(s.integrations.id, integrationId)),
      );
      expect(row!.status).toBe("error");

      // Next turn: the resolver sees the error status and never calls Google.
      google.calls.length = 0;
      const { convId: c2 } = await qualifiedConversation("hello, times?");
      const r2 = await run(c2);
      expect(r2.toolCalls).toEqual([{ name: "get_available_slots", status: "error" }]);
      expect(google.calls).toEqual([]);
    } finally {
      google.revoked = false;
    }
  });
});

describe("agent on Cal.com", () => {
  beforeAll(async () => {
    const enc = encryptSecret(
      keyRing,
      JSON.stringify({ apiKey: "cal_live_x", webhookSecret: "w", webhookId: 1 }),
      `integration:${integrationId}`,
    );
    await m((tx) =>
      tx
        .update(s.integrations)
        .set({
          provider: "calcom",
          status: "connected",
          config: { eventTypeId: 11, calendarKey: `calcom:${integrationId}:11` },
          secretCiphertext: enc.ciphertext,
          dekCiphertext: enc.wrappedDek,
          keyVersion: enc.keyVersion,
          updatedAt: new Date(),
        })
        .where(eq(s.integrations.id, integrationId)),
    );
    resolver = newResolver();
    // Cal.com's schedule, not our working hours, decides: e.g. an evening slot outside 9-5.
    for (const iso of [
      "2026-12-15T00:30:00.000Z",
      "2026-12-15T15:00:00.000Z",
      "2026-12-16T21:00:00.000Z",
      "2026-12-17T15:00:00.000Z",
    ])
      calcom.open.add(iso);
  });

  it("offers Cal.com's own times and books through Cal.com with our id in metadata", async () => {
    const { convId, leadId } = await qualifiedConversation("when are you free?");
    await run(convId);
    expect((await offered(convId)).map((o) => o.label)).toEqual([
      "Mon Dec 14, 6:30 PM CST",
      "Tue Dec 15, 9:00 AM CST",
      "Wed Dec 16, 3:00 PM CST",
    ]);
    await say(convId, "the first one");
    expect((await run(convId)).stateAfter).toBe("BOOKED");
    const [appt] = await m((tx) => tx.select().from(s.appointments).where(eq(s.appointments.leadId, leadId)));
    expect(appt).toMatchObject({
      status: "confirmed",
      providerEventId: "bk_1",
      calendarKey: `calcom:${integrationId}:11`,
    });
    expect(calcom.bookings[0]).toMatchObject({ start: "2026-12-15T00:30:00.000Z" });
    expect(calcom.bookings[0]!.metadata.ourEventId).toMatch(/^[0-9a-f]{32}$/);
    expect(calcom.bookings[0]!.attendee).toMatchObject({
      timeZone: "America/Chicago",
      email: expect.stringContaining("@x.test"),
    });
  });

  it("re-checks with Cal.com before booking: a time taken meanwhile gets alternatives", async () => {
    const { convId } = await qualifiedConversation("what times do you have?");
    await run(convId);
    const first = (await offered(convId))[0]!;
    calcom.open.delete(first.startUtc); // someone booked it on the Cal.com page
    await say(convId, "the first one");
    const r = await run(convId);
    expect(r.stateAfter).not.toBe("BOOKED");
    expect(r.reply).not.toContain(first.label);
    expect(calcom.bookings).toHaveLength(1);
  });

  it("a booking timeout holds the time as pending and tells the lead it's being confirmed", async () => {
    calcom.open.add("2026-12-18T15:00:00.000Z");
    const { convId, leadId } = await qualifiedConversation("got anything?");
    await run(convId);
    await say(convId, "the first one");
    calcom.failCreate = "after";
    try {
      const r = await run(convId);
      expect(r.reply).toMatch(/confirming .* will text you/);
      expect(r.stateAfter).not.toBe("BOOKED");
    } finally {
      calcom.failCreate = null;
    }
    const [appt] = await m((tx) => tx.select().from(s.appointments).where(eq(s.appointments.leadId, leadId)));
    expect(appt).toMatchObject({ status: "pending", providerEventId: null });
    expect(calcom.bookings.at(-1)!.metadata.ourEventId).toMatch(/^[0-9a-f]{32}$/); // made at Cal.com regardless
  });
});
