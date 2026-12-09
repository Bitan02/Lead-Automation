import type { Channel } from "@repo/shared";

export interface OutboundMessage {
  /** Stable per message (our message id); providers that support it get it as an idempotency key. */
  idempotencyKey: string;
  channel: Channel;
  to: string;
  from: string;
  body: string;
  /** Email only. */
  subject?: string;
  /** Where the provider should POST delivery status updates. */
  statusCallbackUrl?: string;
  /** Tenant, for adapters that record per tenant (the mock). */
  organizationId: string;
}

export interface SendResult {
  providerId: string;
  status: "queued" | "sent" | "delivered";
}

/**
 * One adapter per provider. Errors: RetryableError = definitely not sent (safe to retry);
 * UnknownOutcomeError = may have been sent; FatalError = will never succeed (bad number, etc.).
 */
export interface MessagingAdapter {
  readonly name: string;
  readonly channels: readonly Channel[];
  /** True when the provider deduplicates by our idempotency key, so retries are always safe. */
  readonly idempotentSends: boolean;
  /** True when the provider itself replies to STOP/START/HELP (Twilio Advanced Opt-Out). */
  readonly handlesKeywordReplies: boolean;
  send(msg: OutboundMessage): Promise<SendResult>;
  /** Find a message we may already have sent (after an UnknownOutcomeError). */
  lookupSent?(msg: OutboundMessage, since: Date): Promise<SendResult | null>;
}
