import type { Database } from "@repo/db";
import { MockMessagingAdapter, type MessagingAdapter } from "@repo/integrations";
import type { Channel } from "@repo/shared";
import type { WorkerEnv } from "./env";
import { PgMockStore } from "./mock-store";

export interface Messaging {
  adapterFor(channel: Channel): MessagingAdapter;
  providerHandlesKeywords(channel: Channel): boolean;
  fetchInboundEmail?: (emailId: string) => Promise<string>;
  statusCallbackUrl(channel: Channel): string | undefined;
}

/** Picks the provider per channel from env (every provider defaults to the mock). */
export function createMessaging(env: WorkerEnv, db: Database): Messaging {
  const mock = new MockMessagingAdapter(new PgMockStore(db));
  const phone: MessagingAdapter = mock;
  const email: MessagingAdapter = mock;
  const adapterFor = (channel: Channel) => (channel === "email" ? email : phone);
  return {
    adapterFor,
    providerHandlesKeywords: (channel) => adapterFor(channel).handlesKeywordReplies && channel === "sms",
    statusCallbackUrl: () => undefined,
  };
}
