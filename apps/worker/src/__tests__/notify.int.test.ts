import { createDatabase, eq, openHandoff, schema as s, type Database } from "@repo/db";
import { seed, startTestDatabase, withMigrator, type TestDatabase } from "@repo/db/testing";
import type { PlainEmail } from "@repo/integrations";
import { createLogger } from "@repo/shared/logger";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processStaffNotification, type NotifyDeps } from "../processors/notify";
import { relayOnce } from "../processors/relay";

let tdb: TestDatabase;
let db: Database;
let orgId: string;
let n = 0;
const sent: PlainEmail[] = [];
let failSend = false;
const logger = createLogger({ name: "t", level: "silent" });
const deps = (): NotifyDeps => ({
  db,
  logger,
  webOrigin: "https://app.example.test",
  sendEmail: async (e) => {
    if (failSend) throw new Error("smtp down");
    sent.push(e);
  },
});

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl });
  ({ orgId } = await seed(tdb.migratorUrl, {
    slug: "ntf",
    name: "Acme Realty",
    ownerEmail: "owner@ntf.test",
    smsNumber: "+15125550100",
  }));
}, 240_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

beforeEach(() => {
  sent.length = 0;
  failSend = false;
});

const m = <T>(fn: Parameters<typeof withMigrator<T>>[1]) => withMigrator(tdb.migratorUrl, fn);

async function handoff(reason: "requested_human" | "anger" = "requested_human") {
  const i = ++n;
  const [lead] = await m((tx) =>
    tx
      .insert(s.leads)
      .values({ organizationId: orgId, name: `Dana ${i}`, phone: `+1512555${9000 + i}` })
      .returning(),
  );
  const [conv] = await m((tx) =>
    tx
      .insert(s.conversations)
      .values({ organizationId: orgId, leadId: lead!.id, channel: "sms", state: "HANDOFF" })
      .returning(),
  );
  await m((tx) =>
    tx.insert(s.messages).values({
      organizationId: orgId,
      conversationId: conv!.id,
      direction: "in",
      channel: "sms",
      author: "lead",
      body: "can I talk to a real person?",
      status: "received",
      providerId: `p-${i}`,
    }),
  );
  const { handoffId } = await db.withTenant(orgId, (tx) =>
    openHandoff(tx, {
      organizationId: orgId,
      conversationId: conv!.id,
      reason,
      detail: "Lead asked for a human",
    }),
  );
  const [ob] = await m((tx) =>
    tx
      .select()
      .from(s.outbox)
      .where(eq(s.outbox.idempotencyKey, `notify:handoff:${handoffId}`)),
  );
  return { convId: conv!.id, handoffId, outboxId: ob!.id };
}

const outbox = async (id: string) =>
  (await m((tx) => tx.select().from(s.outbox).where(eq(s.outbox.id, id))))[0]!;

describe("staff alerts", () => {
  it("a handoff queues an alert that emails the owner with the transcript and a link", async () => {
    const h = await handoff();
    expect(await outbox(h.outboxId)).toMatchObject({ kind: "notify_staff", status: "pending" });
    expect(await processStaffNotification(deps(), orgId, h.outboxId, { isLast: false })).toEqual({
      status: "sent",
      sent: 1,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("owner@ntf.test");
    expect(sent[0]!.subject).toMatch(/^\[Acme Realty\] Dana \d+ needs a person: asked for a person$/);
    expect(sent[0]!.text).toContain("Lead: can I talk to a real person?");
    expect(sent[0]!.text).toContain(`https://app.example.test/inbox/${h.convId}`);
    expect((await outbox(h.outboxId)).status).toBe("done");
    // Redelivery of the job is a no-op.
    await processStaffNotification(deps(), orgId, h.outboxId, { isLast: false });
    expect(sent).toHaveLength(1);
  });

  it("uses the configured alert list instead of owners, without duplicates", async () => {
    await m((tx) =>
      tx
        .update(s.agentSettings)
        .set({ handoffNotifyEmails: ["desk@ntf.test", "desk@ntf.test", "ana@ntf.test"] })
        .where(eq(s.agentSettings.organizationId, orgId)),
    );
    try {
      const h = await handoff("anger");
      await processStaffNotification(deps(), orgId, h.outboxId, { isLast: false });
      expect(sent.map((e) => e.to)).toEqual(["desk@ntf.test", "ana@ntf.test"]);
      expect(sent[0]!.subject).toContain("sounds upset");
    } finally {
      await m((tx) =>
        tx
          .update(s.agentSettings)
          .set({ handoffNotifyEmails: [] })
          .where(eq(s.agentSettings.organizationId, orgId)),
      );
    }
  });

  it("skips a handoff staff already resolved", async () => {
    const h = await handoff();
    await m((tx) =>
      tx.update(s.handoffs).set({ resolvedAt: new Date() }).where(eq(s.handoffs.id, h.handoffId)),
    );
    expect((await processStaffNotification(deps(), orgId, h.outboxId, { isLast: false })).status).toMatch(
      /skipped/,
    );
    expect(sent).toHaveLength(0);
  });

  it("SMTP failures retry; the last attempt dead-letters the row", async () => {
    const h = await handoff();
    failSend = true;
    await expect(processStaffNotification(deps(), orgId, h.outboxId, { isLast: false })).rejects.toThrow(
      "smtp down",
    );
    expect((await outbox(h.outboxId)).status).toBe("pending");
    await expect(processStaffNotification(deps(), orgId, h.outboxId, { isLast: true })).rejects.toThrow(
      "smtp down",
    );
    expect((await outbox(h.outboxId)).status).toBe("dead");
  });

  it("the relay hands alerts to the dispatch queue", async () => {
    const h = await handoff();
    const enqueued: string[] = [];
    const producer = { dispatch: async (_o: string, id: string) => void enqueued.push(id) } as never;
    await relayOnce({ db, producer, logger });
    expect(enqueued).toContain(h.outboxId);
    expect((await outbox(h.outboxId)).status).toBe("dispatched");
  });
});
