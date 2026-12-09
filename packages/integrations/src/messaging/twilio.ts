import { request, type Fetch } from "../http";
import type { MessagingAdapter, OutboundMessage, SendResult } from "./types";

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  fetch?: Fetch;
  baseUrl?: string;
}

interface TwilioMessage {
  sid: string;
  status: string;
  to: string;
  from: string;
  body: string;
  date_created: string;
}

const STATUS: Record<string, SendResult["status"]> = {
  delivered: "delivered",
  read: "delivered",
  sent: "sent",
};

/**
 * Twilio Programmable Messaging (SMS and WhatsApp) over the REST API.
 * https://www.twilio.com/docs/messaging/api/message-resource
 *
 * Twilio has no idempotency key, so an ambiguous failure is reported as UnknownOutcomeError and
 * dispatch reconciles with lookupSent() before resending (risk R3).
 */
export class TwilioAdapter implements MessagingAdapter {
  readonly name = "twilio";
  readonly channels = ["sms", "whatsapp"] as const;
  readonly idempotentSends = false;
  /** Twilio answers STOP/START/HELP on SMS itself (default and Advanced Opt-Out). */
  readonly handlesKeywordReplies = true;
  private readonly fetch: Fetch;
  private readonly base: string;

  constructor(private readonly cfg: TwilioConfig) {
    this.fetch = cfg.fetch ?? fetch;
    this.base = `${cfg.baseUrl ?? "https://api.twilio.com"}/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}`;
  }

  private get auth() {
    return `Basic ${Buffer.from(`${this.cfg.accountSid}:${this.cfg.authToken}`).toString("base64")}`;
  }

  private addr(msg: OutboundMessage, a: string) {
    return msg.channel === "whatsapp" ? `whatsapp:${a}` : a;
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const form = new URLSearchParams({
      To: this.addr(msg, msg.to),
      From: this.addr(msg, msg.from),
      Body: msg.body,
    });
    if (msg.statusCallbackUrl) form.set("StatusCallback", msg.statusCallbackUrl);
    const res = await request(
      this.fetch,
      `${this.base}/Messages.json`,
      {
        method: "POST",
        headers: { authorization: this.auth, "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      },
      { provider: "twilio", idempotent: false },
    );
    const json = (await res.json()) as TwilioMessage;
    return { providerId: json.sid, status: STATUS[json.status] ?? "queued" };
  }

  /**
   * Most recent messages from our number to the lead, matched on body and creation time. Filters
   * by To/From only and checks the time locally (keeps us off date-filter syntax details).
   */
  async lookupSent(msg: OutboundMessage, since: Date): Promise<SendResult | null> {
    const q = new URLSearchParams({
      To: this.addr(msg, msg.to),
      From: this.addr(msg, msg.from),
      PageSize: "50",
    });
    const res = await request(
      this.fetch,
      `${this.base}/Messages.json?${q.toString()}`,
      { method: "GET", headers: { authorization: this.auth } },
      { provider: "twilio", idempotent: true },
    );
    const json = (await res.json()) as { messages?: TwilioMessage[] };
    const cutoff = since.getTime() - 60_000; // allow clock skew
    const hit = (json.messages ?? []).find(
      (m) => m.body === msg.body && Date.parse(m.date_created) >= cutoff,
    );
    return hit ? { providerId: hit.sid, status: STATUS[hit.status] ?? "queued" } : null;
  }
}
