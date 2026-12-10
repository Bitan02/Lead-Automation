import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SAMPLE_EMAIL_DOMAIN, seedDemoHistory } from "../demo-history";
import * as s from "../schema";
import { seed } from "../seed";
import { startTestDatabase, type TestDatabase } from "../testing";

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await startTestDatabase();
}, 180_000);
afterAll(async () => tdb?.stop());

it("sample history is consistent, never in the future, and added only once", async () => {
  await seed(tdb.migratorUrl);
  const now = new Date("2026-12-10T18:00:00Z");
  const first = await seedDemoHistory(tdb.migratorUrl, { now });
  expect(first.created).toBeGreaterThan(60);
  expect(await seedDemoHistory(tdb.migratorUrl, { now })).toEqual({ created: 0, skipped: true });

  const client = postgres(tdb.migratorUrl, { max: 1 });
  try {
    const db = drizzle(client, { schema: s });
    const leads = await db.select().from(s.leads);
    const convs = await db.select().from(s.conversations);
    const msgs = await db.select().from(s.messages);
    const appts = await db.select().from(s.appointments);
    expect(leads).toHaveLength(first.created);
    expect(leads.every((l) => l.email!.endsWith(`@${SAMPLE_EMAIL_DOMAIN}`))).toBe(true);
    expect(msgs.every((m) => m.createdAt <= now)).toBe(true);
    expect(leads.every((l) => l.createdAt <= now)).toBe(true);
    // Every conversation starts with the lead's message; booked ones have exactly one appointment.
    for (const c of convs) {
      const mine = msgs.filter((m) => m.conversationId === c.id).sort((a, b) => +a.createdAt - +b.createdAt);
      expect(mine[0]!.direction).toBe("in");
      const booked = appts.filter((a) => a.conversationId === c.id);
      expect(booked).toHaveLength(c.state === "BOOKED" ? 1 : 0);
    }
    const kinds = new Set(convs.map((c) => c.state));
    for (const k of ["BOOKED", "BOOKING", "QUALIFYING", "HANDOFF", "DISQUALIFIED"])
      expect(kinds).toContain(k);
    // Past appointments are completed or no-shows; future ones confirmed.
    for (const a of appts) expect(a.status).toMatch(a.endsAt < now ? /^(completed|no_show)$/ : /^confirmed$/);
  } finally {
    await client.end();
  }
});
