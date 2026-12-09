import type { Database } from "@repo/db";
import {
  MockMessagingAdapter,
  ResendAdapter,
  TwilioAdapter,
  type MessagingAdapter,
} from "@repo/integrations";
import type { Channel } from "@repo/shared";
import type { WorkerEnv } from "./env";
import { PgMockStore } from "./mock-store";

export interface Messaging {
  adapterFor(channel: Channel): MessagingAdapter;
  providerHandlesKeywords(channel: Channel): boolean;
  fetchInboundEmail?: (emailId: string) => Promise<string>;
  statusCallbackUrl(channel: Channel): string | undefined;
}

/**
 * Picks the provider per channel from env. Every provider defaults to the mock; a real one needs
 * its keys, and boot fails loudly if they are missing.
 */
export function createMessaging(env: WorkerEnv, db: Database): Messaging {
  const mock = new MockMessagingAdapter(new PgMockStore(db));

  let phone: MessagingAdapter = mock;
  if (env.MESSAGING_PROVIDER === "twilio") {
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
      throw new Error("MESSAGING_PROVIDER=twilio needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN");
    }
    phone = new TwilioAdapter({ accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN });
  }

  let email: MessagingAdapter = mock;
  let fetchInboundEmail: Messaging["fetchInboundEmail"];
  if (env.EMAIL_PROVIDER === "resend") {
    if (!env.RESEND_API_KEY) throw new Error("EMAIL_PROVIDER=resend needs RESEND_API_KEY");
    const resend = new ResendAdapter({ apiKey: env.RESEND_API_KEY });
    email = resend;
    fetchInboundEmail = (id) => resend.fetchInboundEmail(id);
  }

  const adapterFor = (channel: Channel) => (channel === "email" ? email : phone);
  return {
    adapterFor,
    // Carriers' keyword handling covers SMS; WhatsApp and email confirmations are ours to send.
    providerHandlesKeywords: (channel) => channel === "sms" && adapterFor(channel).handlesKeywordReplies,
    fetchInboundEmail,
    statusCallbackUrl: (channel) =>
      channel !== "email" && phone.name === "twilio"
        ? new URL("/webhooks/twilio/status", env.PUBLIC_API_URL).toString()
        : undefined,
  };
}
