import { and, eq, inArray, lt, lte, OUTBOX_CHANNEL, schema as s, sql, type Database } from "@repo/db";
import type { Producer } from "@repo/queue";
import type { Logger } from "@repo/shared/logger";

export interface RelayDeps {
  db: Database;
  producer: Producer;
  logger: Logger;
}

const BATCH = 100;
/** Fallback poll when no NOTIFY arrives (missed while disconnected, or delayed rows coming due). */
const POLL_MS = 5_000;
/** Rows claimed this long ago are re-enqueued; the job id = outbox id makes that a no-op if the job exists. */
const STALE_DISPATCHED_MS = 5 * 60_000;
/** Webhook events still `received` after this are re-enqueued for ingest. */
const STALE_WEBHOOK_MS = 60_000;

/**
 * Outbox relay (ADR-0007): claims due rows with FOR UPDATE SKIP LOCKED (so several workers can run
 * it) and enqueues dispatch jobs with jobId = outbox id. Enqueue happens before the claim commits:
 * a crash in between leaves the row pending and the retry enqueues the same job id again (no-op).
 */
const DISPATCHED_KINDS = new Set(["send_message", "notify_staff", "crm_upsert"]);

export async function relayOnce(deps: RelayDeps): Promise<number> {
  return deps.db.withSystem(async (tx) => {
    const rows = await tx
      .select({ id: s.outbox.id, organizationId: s.outbox.organizationId, kind: s.outbox.kind })
      .from(s.outbox)
      .where(and(eq(s.outbox.status, "pending"), lte(s.outbox.availableAt, new Date())))
      .orderBy(s.outbox.availableAt)
      .limit(BATCH)
      .for("update", { skipLocked: true });
    if (rows.length === 0) return 0;
    // Messages, staff alerts and CRM syncs go to dispatch (which picks the processor by kind).
    const routable = rows.filter((r) => DISPATCHED_KINDS.has(r.kind));
    for (const r of routable) await deps.producer.dispatch(r.organizationId, r.id);
    const ids = routable.map((r) => r.id);
    if (ids.length) {
      await tx.update(s.outbox).set({ status: "dispatched" }).where(inArray(s.outbox.id, ids));
    }
    return ids.length;
  });
}

/** Recovers work whose queue job may have been lost (Redis restart without persistence, crash). */
export async function sweepOnce(deps: RelayDeps): Promise<{ outbox: number; webhooks: number }> {
  const now = Date.now();
  const stuckOutbox = await deps.db.withSystem((tx) =>
    tx
      .select({ id: s.outbox.id, organizationId: s.outbox.organizationId })
      .from(s.outbox)
      .where(
        and(eq(s.outbox.status, "dispatched"), lt(s.outbox.updatedAt, new Date(now - STALE_DISPATCHED_MS))),
      )
      .limit(BATCH),
  );
  for (const r of stuckOutbox) await deps.producer.dispatch(r.organizationId, r.id);
  if (stuckOutbox.length) {
    // Touch them so the next sweep waits another window.
    await deps.db.withSystem((tx) =>
      tx
        .update(s.outbox)
        .set({ updatedAt: sql`now()` })
        .where(
          inArray(
            s.outbox.id,
            stuckOutbox.map((r) => r.id),
          ),
        ),
    );
  }

  const stuckWebhooks = await deps.db.withSystem((tx) =>
    tx
      .select({ id: s.webhookEvents.id })
      .from(s.webhookEvents)
      .where(
        and(
          eq(s.webhookEvents.status, "received"),
          lt(s.webhookEvents.receivedAt, new Date(now - STALE_WEBHOOK_MS)),
        ),
      )
      .limit(BATCH),
  );
  for (const r of stuckWebhooks) await deps.producer.ingest(r.id);
  return { outbox: stuckOutbox.length, webhooks: stuckWebhooks.length };
}

/** Runs the relay: immediately on NOTIFY, and on a timer as a fallback. Returns a stop function. */
export async function startRelay(deps: RelayDeps, opts: { pollMs?: number; sweepMs?: number } = {}) {
  let running = false;
  let again = false;
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    if (running) {
      again = true; // coalesce notifications that arrive mid-run
      return;
    }
    running = true;
    try {
      do {
        again = false;
        while ((await relayOnce(deps)) === BATCH) {
          /* drain */
        }
      } while (again && !stopped);
    } catch (err) {
      deps.logger.error({ err }, "outbox relay failed");
    } finally {
      running = false;
    }
  };

  const unlisten = await deps.db.listen(OUTBOX_CHANNEL, () => void tick());
  const poll = setInterval(() => void tick(), opts.pollMs ?? POLL_MS);
  const sweep = setInterval(() => {
    sweepOnce(deps)
      .then((r) => {
        if (r.outbox || r.webhooks) deps.logger.warn(r, "re-enqueued stale work");
      })
      .catch((err: unknown) => deps.logger.error({ err }, "sweeper failed"));
  }, opts.sweepMs ?? 60_000);
  void tick();

  return async () => {
    stopped = true;
    clearInterval(poll);
    clearInterval(sweep);
    await unlisten();
    while (running) await new Promise((r) => setTimeout(r, 20));
  };
}
