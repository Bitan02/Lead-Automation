import { RetryableError } from "@repo/shared";
import { describe, expect, it } from "vitest";
import { FatalError, UnknownOutcomeError } from "../errors";
import { InMemoryMockStore, MockMessagingAdapter } from "../messaging/mock";
import type { OutboundMessage } from "../messaging/types";

const msg: OutboundMessage = {
  idempotencyKey: "m-1",
  channel: "sms",
  to: "+15125550111",
  from: "+15125550100",
  body: "Hi",
  organizationId: "org",
};

describe("MockMessagingAdapter", () => {
  it("records sends", async () => {
    const store = new InMemoryMockStore();
    const r = await new MockMessagingAdapter(store).send(msg);
    expect(r.providerId).toMatch(/^MOCK/);
    expect(store.sent).toHaveLength(1);
  });

  it("simulates each failure mode", async () => {
    const store = new InMemoryMockStore();
    const a = new MockMessagingAdapter(store);
    a.failNext("retryable", "fatal", "unknown_sent", "unknown_not_sent");
    await expect(a.send(msg)).rejects.toBeInstanceOf(RetryableError);
    await expect(a.send(msg)).rejects.toBeInstanceOf(FatalError);
    await expect(a.send(msg)).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(await a.lookupSent(msg)).not.toBeNull(); // it did go out
    await expect(a.send({ ...msg, idempotencyKey: "m-2" })).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(await a.lookupSent({ ...msg, idempotencyKey: "m-2" })).toBeNull(); // it did not
  });
});
