import type { Channel } from "@repo/shared";
import { and, eq, sql } from "drizzle-orm";
import type { TenantTx } from "./client";
import * as s from "./schema";

export interface SendMessagePayload {
  messageId: string;
  /**
   * Opt-out and HELP confirmations must reach a lead who just opted out; every other message is
   * blocked at dispatch for opted-out leads.
   */
  allowOptedOut?: boolean;
}

export interface QueueOutboundArgs {
  organizationId: string;
  conversationId: string;
  channel: Channel;
  body: string;
  subject?: string;
  author: "ai" | "human" | "system";
  authorUserId?: string;
  /** Stable key for retried producers (e.g. `run:<agentRunId>:<seq>`). Defaults to the message id. */
  idempotencyKey?: string;
  allowOptedOut?: boolean;
}

/**
 * Transactional outbox (ADR-0007): the outbound message row and its outbox row are written in the
 * caller's transaction, so a message exists if and only if the state change that produced it
 * committed. NOTIFY wakes the relay at commit time.
 */
export async function queueOutboundMessage(
  tx: TenantTx,
  a: QueueOutboundArgs,
): Promise<{ messageId: string; outboxId: string; duplicate: boolean }> {
  if (a.idempotencyKey) {
    const [existing] = await tx
      .select({ id: s.outbox.id, payload: s.outbox.payload })
      .from(s.outbox)
      .where(
        and(eq(s.outbox.idempotencyKey, a.idempotencyKey), eq(s.outbox.organizationId, a.organizationId)),
      )
      .limit(1);
    if (existing) {
      return {
        messageId: (existing.payload as unknown as SendMessagePayload).messageId,
        outboxId: existing.id,
        duplicate: true,
      };
    }
  }
  const [msg] = await tx
    .insert(s.messages)
    .values({
      organizationId: a.organizationId,
      conversationId: a.conversationId,
      direction: "out",
      channel: a.channel,
      author: a.author,
      authorUserId: a.authorUserId,
      body: a.body,
      subject: a.subject,
      status: "queued",
    })
    .returning({ id: s.messages.id });
  const payload: SendMessagePayload = { messageId: msg!.id, allowOptedOut: a.allowOptedOut || undefined };
  const [ob] = await tx
    .insert(s.outbox)
    .values({
      organizationId: a.organizationId,
      kind: "send_message",
      payload: payload as unknown as Record<string, unknown>,
      idempotencyKey: a.idempotencyKey ?? `msg:${msg!.id}`,
    })
    .returning({ id: s.outbox.id });
  await notifyOutbox(tx);
  return { messageId: msg!.id, outboxId: ob!.id, duplicate: false };
}

export const OUTBOX_CHANNEL = "outbox";

/** Delivered when the transaction commits (and dropped if it rolls back). */
export async function notifyOutbox(tx: TenantTx) {
  await tx.execute(sql`select pg_notify(${OUTBOX_CHANNEL}, '')`);
}

/** What a staff alert is about; the worker builds the email from current data at send time. */
export type StaffNotification =
  { event: "handoff"; handoffId: string } | { event: "budget"; percent: number; period: string };

/**
 * Queues a non-message outbox job (staff alert, CRM sync) in the caller's transaction. A repeated
 * idempotency key is a no-op, so producers can call this freely on retries.
 */
export async function queueOutboxJob(
  tx: TenantTx,
  a: {
    organizationId: string;
    kind: "notify_staff" | "crm_upsert";
    payload: Record<string, unknown>;
    idempotencyKey: string;
    availableAt?: Date;
  },
): Promise<{ outboxId: string | null }> {
  const [row] = await tx
    .insert(s.outbox)
    .values({
      organizationId: a.organizationId,
      kind: a.kind,
      payload: a.payload,
      idempotencyKey: a.idempotencyKey,
      ...(a.availableAt ? { availableAt: a.availableAt } : {}),
    })
    .onConflictDoNothing({ target: s.outbox.idempotencyKey })
    .returning({ id: s.outbox.id });
  if (row) await notifyOutbox(tx);
  return { outboxId: row?.id ?? null };
}

/** What changed; the CRM worker reads current state, so one row may carry several updates. */
export interface CrmSyncPayload {
  [key: string]: unknown;
  leadId?: string;
  appointmentId?: string;
  handoffId?: string;
}

/**
 * Queues a CRM sync (outbox kind crm_upsert) if the tenant has a connected CRM. `key` dedupes:
 * the same change queued twice syncs once.
 */
export async function queueCrmSync(
  tx: TenantTx,
  a: { organizationId: string; key: string } & CrmSyncPayload,
): Promise<boolean> {
  const [crm] = await tx
    .select({ id: s.integrations.id })
    .from(s.integrations)
    .where(and(eq(s.integrations.kind, "crm"), eq(s.integrations.status, "connected")))
    .limit(1);
  if (!crm) return false;
  const { organizationId, key, ...payload } = a;
  const r = await queueOutboxJob(tx, {
    organizationId,
    kind: "crm_upsert",
    payload,
    idempotencyKey: `crm:${key}`,
  });
  return r.outboxId !== null;
}

export type HandoffReason = (typeof s.handoffs.$inferInsert)["reason"];

/**
 * Opens a handoff and queues the email alert to staff in the same transaction. Staff-initiated
 * takeovers don't alert (`notify: false`): the person who took over already knows.
 */
export async function openHandoff(
  tx: TenantTx,
  a: {
    organizationId: string;
    conversationId: string;
    reason: HandoffReason;
    detail?: string | null;
    notify?: boolean;
    /** Test chat: no alert, no CRM note. */
    sandbox?: boolean;
  },
): Promise<{ handoffId: string }> {
  const [h] = await tx
    .insert(s.handoffs)
    .values({
      organizationId: a.organizationId,
      conversationId: a.conversationId,
      reason: a.reason,
      detail: a.detail,
    })
    .returning({ id: s.handoffs.id });
  if (a.sandbox) return { handoffId: h!.id };
  await queueCrmSync(tx, { organizationId: a.organizationId, handoffId: h!.id, key: `handoff:${h!.id}` });
  if (a.notify !== false) {
    const payload: StaffNotification = { event: "handoff", handoffId: h!.id };
    await queueOutboxJob(tx, {
      organizationId: a.organizationId,
      kind: "notify_staff",
      payload,
      idempotencyKey: `notify:handoff:${h!.id}`,
    });
  }
  return { handoffId: h!.id };
}
