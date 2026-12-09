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
