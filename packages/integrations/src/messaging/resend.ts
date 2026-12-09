import { request, type Fetch } from "../http";
import type { MessagingAdapter, OutboundMessage, SendResult } from "./types";

export interface ResendConfig {
  apiKey: string;
  fetch?: Fetch;
  baseUrl?: string;
}

/**
 * Resend email over the REST API. https://resend.com/docs/api-reference/emails/send-email
 * Resend dedupes by `Idempotency-Key` for 24 h, so every retry is safe (no reconciliation needed).
 */
export class ResendAdapter implements MessagingAdapter {
  readonly name = "resend";
  readonly channels = ["email"] as const;
  readonly idempotentSends = true;
  readonly handlesKeywordReplies = false;
  private readonly fetch: Fetch;
  private readonly base: string;

  constructor(private readonly cfg: ResendConfig) {
    this.fetch = cfg.fetch ?? fetch;
    this.base = cfg.baseUrl ?? "https://api.resend.com";
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const res = await request(
      this.fetch,
      `${this.base}/emails`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cfg.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": msg.idempotencyKey.slice(0, 256),
        },
        body: JSON.stringify({
          from: msg.from,
          to: [msg.to],
          subject: msg.subject ?? "(no subject)",
          text: msg.body,
          reply_to: msg.from,
        }),
      },
      { provider: "resend", idempotent: true },
    );
    const json = (await res.json()) as { id: string };
    return { providerId: json.id, status: "sent" };
  }

  /** Received-email webhooks carry metadata only; this fetches the body. */
  async fetchInboundEmail(emailId: string): Promise<string> {
    const res = await request(
      this.fetch,
      `${this.base}/emails/receiving/${encodeURIComponent(emailId)}`,
      { method: "GET", headers: { authorization: `Bearer ${this.cfg.apiKey}` } },
      { provider: "resend", idempotent: true },
    );
    const json = (await res.json()) as { text?: string | null; html?: string | null };
    if (json.text) return json.text;
    return htmlToText(json.html ?? "");
  }
}

/** Good enough for reply text: drop tags, decode the common entities, collapse blank lines. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
