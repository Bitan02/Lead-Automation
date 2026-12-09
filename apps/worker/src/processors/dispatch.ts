import {
  and,
  eq,
  inArray,
  schema as s,
  sql,
  type Database,
  type SendMessagePayload,
  type TenantTx,
} from "@repo/db";
import {
  FatalError,
  RetryableError,
  UnknownOutcomeError,
  type MessagingAdapter,
  type OutboundMessage,
} from "@repo/integrations";
import type { Channel } from "@repo/shared";
import type { Logger } from "@repo/shared/logger";

export interface DispatchDeps {
  db: Database;
  logger: Logger;
  adapterFor(channel: Channel): MessagingAdapter;
  /** Where providers POST delivery updates (Twilio StatusCallback). */
  statusCallbackUrl?: (channel: Channel) => string | undefined;
  /** CRM syncs share the dispatch queue too. */
  crmSync?: (orgId: string, outboxId: string, attempt: { isLast: boolean }) => Promise<{ status: string }>;
  /** Staff alerts share the dispatch queue. */
  notifyStaff?: (
    orgId: string,
    outboxId: string,
    attempt: { isLast: boolean },
  ) => Promise<{ status: string }>;
}

/**
 * If a previous attempt may have reached the provider and the lookup finds nothing, wait this long
 * before resending (providers' message lists lag a little). Risk R3 in ARCHITECTURE.md.
 */
export const RECONCILE_GRACE_MS = 30_000;

type Prepared =
  | { done: string }
  | {
      send: OutboundMessage;
      adapter: MessagingAdapter;
      messageId: string;
      reconcileSince?: Date;
      uncertainSince?: Date;
    };

/**
 * dispatch: sends one outbox `send_message` row. The message is marked `sending` and committed
 * BEFORE the provider call, so a crash mid-call leaves evidence; the next attempt reconciles
 * (lookupSent) instead of sending blindly. Results are recorded in a second transaction.
 */
export async function processDispatch(
  deps: DispatchDeps,
  orgId: string,
  outboxId: string,
  attempt: { isLast: boolean },
): Promise<{ status: string; providerId?: string }> {
  if (deps.notifyStaff || deps.crmSync) {
    const [ob] = await deps.db.withTenant(orgId, (tx) =>
      tx.select({ kind: s.outbox.kind }).from(s.outbox).where(eq(s.outbox.id, outboxId)),
    );
    if (ob?.kind === "notify_staff" && deps.notifyStaff) return deps.notifyStaff(orgId, outboxId, attempt);
    if (ob?.kind === "crm_upsert" && deps.crmSync) return deps.crmSync(orgId, outboxId, attempt);
  }
  const prepared = await deps.db.withTenant(orgId, (tx) => prepare(deps, tx, orgId, outboxId));
  if ("done" in prepared) return { status: prepared.done };
  const { send, adapter, messageId } = prepared;

  // Reconcile a possibly-sent message before sending again.
  if (prepared.reconcileSince && adapter.lookupSent) {
    const found = await adapter.lookupSent(send, prepared.reconcileSince);
    if (found) {
      await record(deps, orgId, outboxId, messageId, { status: found.status, providerId: found.providerId });
      deps.logger.info({ messageId }, "reconciled: message had been sent");
      return { status: "reconciled", providerId: found.providerId };
    }
    if (
      !adapter.idempotentSends &&
      prepared.uncertainSince &&
      Date.now() - prepared.uncertainSince.getTime() < RECONCILE_GRACE_MS
    ) {
      throw new RetryableError("waiting for provider message list before resending", {
        retryAfterMs: RECONCILE_GRACE_MS,
      });
    }
  }

  try {
    const result = await adapter.send(send);
    await record(deps, orgId, outboxId, messageId, { status: result.status, providerId: result.providerId });
    return { status: result.status, providerId: result.providerId };
  } catch (err) {
    if (err instanceof FatalError || (attempt.isLast && !(err instanceof UnknownOutcomeError))) {
      await fail(deps, orgId, outboxId, messageId, err as Error);
      throw err instanceof FatalError ? err : new FatalError((err as Error).message, { cause: err });
    }
    if (err instanceof UnknownOutcomeError) {
      await setMessage(deps, orgId, messageId, "unknown", outboxId, err.message);
      if (attempt.isLast) {
        // Leave it `unknown` for staff to check rather than risk a duplicate.
        await deps.db.withTenant(orgId, (tx) =>
          tx
            .update(s.outbox)
            .set({ status: "dead", lastError: err.message })
            .where(eq(s.outbox.id, outboxId)),
        );
      }
      throw new RetryableError(err.message, { retryAfterMs: 5_000 });
    }
    // Definitely not sent: back to queued so the retry sends it.
    await setMessage(deps, orgId, messageId, "queued", outboxId, (err as Error).message);
    throw err;
  }
}

async function prepare(deps: DispatchDeps, tx: TenantTx, orgId: string, outboxId: string): Promise<Prepared> {
  const [ob] = await tx.select().from(s.outbox).where(eq(s.outbox.id, outboxId)).for("update");
  if (!ob) return { done: "missing" };
  if (ob.status === "done" || ob.status === "dead") return { done: ob.status };
  if (ob.kind !== "send_message") throw new FatalError(`dispatch cannot handle ${ob.kind}`);
  const payload = ob.payload as unknown as SendMessagePayload;

  const [row] = await tx
    .select({ msg: s.messages, conv: s.conversations, lead: s.leads })
    .from(s.messages)
    .innerJoin(s.conversations, eq(s.conversations.id, s.messages.conversationId))
    .innerJoin(s.leads, eq(s.leads.id, s.conversations.leadId))
    .where(eq(s.messages.id, payload.messageId))
    .for("update", { of: s.messages });
  if (!row) {
    await tx
      .update(s.outbox)
      .set({ status: "dead", lastError: "message deleted" })
      .where(eq(s.outbox.id, outboxId));
    return { done: "dead" };
  }
  const { msg, conv, lead } = row;
  if (msg.status === "sent" || msg.status === "delivered" || msg.status === "failed") {
    await tx.update(s.outbox).set({ status: "done" }).where(eq(s.outbox.id, outboxId));
    return { done: "already_" + msg.status };
  }

  // Guards, re-checked at send time: state may have changed since the message was queued.
  const block = (code: string) => blockMessage(tx, outboxId, msg.id, code);
  if (lead.optedOutAt && !payload.allowOptedOut) return block("opted_out");
  if (msg.author === "ai" && conv.control === "human") return block("human_takeover");

  const to = msg.channel === "email" ? lead.email : lead.phone;
  if (!to) return block(`no_${msg.channel === "email" ? "email" : "phone"}`);
  const from = await senderAddress(tx, msg.channel);
  if (!from) return block("no_sender_address");

  const uncertain = msg.status === "sending" || msg.status === "unknown";
  await tx.update(s.messages).set({ status: "sending" }).where(eq(s.messages.id, msg.id));
  await tx
    .update(s.outbox)
    .set({ attempts: sql`${s.outbox.attempts} + 1` })
    .where(eq(s.outbox.id, outboxId));

  let subject = msg.subject ?? undefined;
  if (msg.channel === "email" && !subject) {
    const [settings] = await tx.select({ name: s.agentSettings.businessName }).from(s.agentSettings).limit(1);
    subject = `Message from ${settings?.name ?? "us"}`;
  }

  return {
    messageId: msg.id,
    adapter: deps.adapterFor(msg.channel),
    reconcileSince: uncertain ? msg.createdAt : undefined,
    uncertainSince: uncertain ? msg.updatedAt : undefined,
    send: {
      idempotencyKey: msg.id,
      channel: msg.channel,
      to,
      from,
      body: msg.body,
      subject,
      statusCallbackUrl: deps.statusCallbackUrl?.(msg.channel),
      organizationId: orgId,
    },
  };
}

async function senderAddress(tx: TenantTx, channel: Channel): Promise<string | undefined> {
  const candidates: Channel[] = channel === "whatsapp" ? ["whatsapp", "sms"] : [channel];
  const rows = await tx
    .select({ channel: s.channelAddresses.channel, address: s.channelAddresses.address })
    .from(s.channelAddresses)
    .where(inArray(s.channelAddresses.channel, candidates));
  return (rows.find((r) => r.channel === channel) ?? rows[0])?.address;
}

async function blockMessage(
  tx: TenantTx,
  outboxId: string,
  messageId: string,
  code: string,
): Promise<Prepared> {
  await tx.update(s.messages).set({ status: "failed", errorCode: code }).where(eq(s.messages.id, messageId));
  await tx
    .update(s.outbox)
    .set({ status: "done", lastError: `blocked: ${code}` })
    .where(eq(s.outbox.id, outboxId));
  return { done: `blocked_${code}` };
}

async function record(
  deps: DispatchDeps,
  orgId: string,
  outboxId: string,
  messageId: string,
  r: { status: "queued" | "sent" | "delivered"; providerId: string },
) {
  await deps.db.withTenant(orgId, async (tx) => {
    // A delivery callback may already have advanced it; never move backwards.
    const [m] = await tx
      .update(s.messages)
      .set({
        providerId: r.providerId,
        status: sql`case when ${s.messages.status} in ('delivered','failed') then ${s.messages.status} else ${r.status === "queued" ? "sent" : r.status} end`,
        errorCode: null,
      })
      .where(eq(s.messages.id, messageId))
      .returning({ conversationId: s.messages.conversationId });
    await tx.update(s.outbox).set({ status: "done", lastError: null }).where(eq(s.outbox.id, outboxId));
    if (m)
      await tx
        .update(s.conversations)
        .set({ lastOutboundAt: new Date() })
        .where(eq(s.conversations.id, m.conversationId));
    const period = new Date().toISOString().slice(0, 7);
    await tx
      .insert(s.usageLedger)
      .values({ organizationId: orgId, period, messagesSent: 1 })
      .onConflictDoUpdate({
        target: [s.usageLedger.organizationId, s.usageLedger.period],
        set: { messagesSent: sql`${s.usageLedger.messagesSent} + 1` },
      });
  });
}

async function setMessage(
  deps: DispatchDeps,
  orgId: string,
  messageId: string,
  status: "queued" | "unknown",
  outboxId: string,
  error: string,
) {
  await deps.db.withTenant(orgId, async (tx) => {
    await tx
      .update(s.messages)
      .set({ status })
      .where(and(eq(s.messages.id, messageId), inArray(s.messages.status, ["sending", "unknown"])));
    await tx.update(s.outbox).set({ lastError: error }).where(eq(s.outbox.id, outboxId));
  });
}

async function fail(deps: DispatchDeps, orgId: string, outboxId: string, messageId: string, err: Error) {
  await deps.db.withTenant(orgId, async (tx) => {
    await tx
      .update(s.messages)
      .set({ status: "failed", errorCode: err.name === "FatalError" ? "rejected" : "retries_exhausted" })
      .where(eq(s.messages.id, messageId));
    await tx
      .update(s.outbox)
      .set({ status: "dead", lastError: err.message })
      .where(eq(s.outbox.id, outboxId));
  });
}
