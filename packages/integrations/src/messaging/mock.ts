import { newId, type Channel } from "@repo/shared";
import { FatalError, RetryableError, UnknownOutcomeError } from "../errors";
import type { MessagingAdapter, OutboundMessage, SendResult } from "./types";

export interface MockSentRecord {
  organizationId: string;
  providerId: string;
  idempotencyKey: string;
  channel: Channel;
  to: string;
  from: string;
  subject?: string;
  body: string;
}

/** Where mock "sent" messages go: memory in unit tests, a Postgres table in dev and e2e. */
export interface MockStore {
  record(r: MockSentRecord): Promise<void>;
  findByIdempotencyKey(organizationId: string, key: string): Promise<MockSentRecord | null>;
}

export class InMemoryMockStore implements MockStore {
  readonly sent: MockSentRecord[] = [];
  async record(r: MockSentRecord) {
    this.sent.push(r);
  }
  async findByIdempotencyKey(organizationId: string, key: string) {
    return this.sent.find((s) => s.organizationId === organizationId && s.idempotencyKey === key) ?? null;
  }
}

export type MockFailure = "retryable" | "unknown_sent" | "unknown_not_sent" | "fatal";

/**
 * Mock provider for SMS, WhatsApp and email. Behaves like a real provider including its failure
 * modes: tests (and the simulator) can queue failures with `failNext`, or put `[mock:fatal]` /
 * `[mock:retry]` in a message body.
 */
export class MockMessagingAdapter implements MessagingAdapter {
  readonly name = "mock";
  readonly channels = ["sms", "whatsapp", "email"] as const;
  readonly idempotentSends = false; // behave like Twilio, the strictest case
  readonly handlesKeywordReplies = false;
  private readonly failures: MockFailure[] = [];

  constructor(private readonly store: MockStore) {}

  failNext(...kinds: MockFailure[]) {
    this.failures.push(...kinds);
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const failure =
      this.failures.shift() ??
      (msg.body.includes("[mock:fatal]")
        ? "fatal"
        : msg.body.includes("[mock:retry]")
          ? "retryable"
          : undefined);
    if (failure === "fatal") throw new FatalError("mock: recipient rejected");
    if (failure === "retryable") throw new RetryableError("mock: provider busy", { retryAfterMs: 50 });
    if (failure === "unknown_not_sent")
      throw new UnknownOutcomeError("mock: timeout before provider accepted");

    const record: MockSentRecord = {
      organizationId: msg.organizationId,
      providerId: `MOCK${newId().replace(/-/g, "").slice(0, 24)}`,
      idempotencyKey: msg.idempotencyKey,
      channel: msg.channel,
      to: msg.to,
      from: msg.from,
      subject: msg.subject,
      body: msg.body,
    };
    await this.store.record(record);
    if (failure === "unknown_sent") throw new UnknownOutcomeError("mock: timeout after provider accepted");
    return { providerId: record.providerId, status: "delivered" };
  }

  async lookupSent(msg: OutboundMessage): Promise<SendResult | null> {
    const found = await this.store.findByIdempotencyKey(msg.organizationId, msg.idempotencyKey);
    return found ? { providerId: found.providerId, status: "delivered" } : null;
  }
}
