import { z } from "zod";
import { normalizeEmail, normalizePhone } from "../phone";
import type { NormalizedEvent } from "./types";

/** Twilio inbound SMS / WhatsApp (form params). WhatsApp addresses arrive as "whatsapp:+1...". */
export function normalizeTwilioInbound(p: Record<string, string>): NormalizedEvent {
  const whatsapp = (p.From ?? "").startsWith("whatsapp:");
  const from = normalizePhone(p.From);
  const to = normalizePhone(p.To);
  if (!p.MessageSid || !from || !to) return { kind: "ignored", reason: "missing MessageSid/From/To" };
  return {
    kind: "inbound_message",
    channel: whatsapp ? "whatsapp" : "sms",
    from,
    to,
    body: p.Body ?? "",
    providerMessageId: p.MessageSid,
    senderName: p.ProfileName || undefined,
  };
}

const TWILIO_STATUS: Record<string, "sent" | "delivered" | "failed" | undefined> = {
  sent: "sent",
  delivered: "delivered",
  read: "delivered",
  failed: "failed",
  undelivered: "failed",
  canceled: "failed",
};

export function normalizeTwilioStatus(p: Record<string, string>): NormalizedEvent {
  const status = TWILIO_STATUS[p.MessageStatus ?? ""];
  if (!p.MessageSid || !status)
    return { kind: "ignored", reason: `status ${p.MessageStatus ?? "?"} not tracked` };
  return {
    kind: "status_update",
    channel: (p.From ?? "").startsWith("whatsapp:") ? "whatsapp" : "sms",
    providerMessageId: p.MessageSid,
    status,
    errorCode: p.ErrorCode || undefined,
  };
}

/**
 * Resend webhooks. `email.received` carries metadata only; the ingest worker fetches the body
 * through the adapter and passes it in as `body`.
 */
const ResendEvent = z.object({
  type: z.string(),
  data: z.looseObject({
    email_id: z.string().optional(),
    from: z.string().optional(),
    to: z.union([z.array(z.string()), z.string()]).optional(),
    subject: z.string().optional(),
  }),
});

export function normalizeResend(payload: unknown, body?: string): NormalizedEvent {
  const parsed = ResendEvent.safeParse(payload);
  if (!parsed.success) return { kind: "ignored", reason: "unrecognized Resend payload" };
  const { type, data } = parsed.data;
  if (type === "email.received") {
    const from = normalizeEmail(data.from);
    const to = normalizeEmail(Array.isArray(data.to) ? data.to[0] : data.to);
    if (!data.email_id || !from || !to) return { kind: "ignored", reason: "missing email_id/from/to" };
    return {
      kind: "inbound_message",
      channel: "email",
      from,
      to,
      body: stripQuotedReply(body ?? ""),
      providerMessageId: data.email_id,
      subject: data.subject,
      senderName: data.from?.match(/^\s*"?([^"<]+?)"?\s*</)?.[1],
    };
  }
  const statusMap: Record<string, "sent" | "delivered" | "failed"> = {
    "email.sent": "sent",
    "email.delivered": "delivered",
    "email.bounced": "failed",
    "email.failed": "failed",
  };
  const status = statusMap[type];
  if (status && data.email_id)
    return { kind: "status_update", channel: "email", providerMessageId: data.email_id, status };
  return { kind: "ignored", reason: `event ${type} not tracked` };
}

/** Keep only the new part of an email reply (drop "On ... wrote:" and quoted lines). */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (/^On .+wrote:\s*$/.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^From: /.test(line))
      break;
    if (line.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

/** Lead capture: forms, the widget and generic webhooks (Zapier, Meta Lead Ads via Zapier, Typeform). */
export const LeadPayload = z.object({
  name: z.string().trim().max(200).optional(),
  first_name: z.string().trim().max(100).optional(),
  last_name: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(40).optional(),
  email: z.string().trim().max(320).optional(),
  message: z.string().trim().max(5000).optional(),
  /** Exact consent text the lead agreed to (required for SMS/WhatsApp outreach). */
  consent_text: z.string().trim().max(2000).optional(),
  page_url: z.string().trim().max(2000).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  /** Honeypot: real users never fill it. */
  website: z.string().optional(),
});
export type LeadPayload = z.infer<typeof LeadPayload>;

export function normalizeLead(sourceKey: string, payload: unknown): NormalizedEvent {
  const parsed = LeadPayload.safeParse(payload);
  if (!parsed.success) return { kind: "ignored", reason: "invalid lead payload" };
  const p = parsed.data;
  if (p.website) return { kind: "ignored", reason: "honeypot" };
  const phone = normalizePhone(p.phone) ?? undefined;
  const email = normalizeEmail(p.email) ?? undefined;
  if (!phone && !email) return { kind: "ignored", reason: "lead has no valid phone or email" };
  const name = p.name || [p.first_name, p.last_name].filter(Boolean).join(" ") || undefined;
  return {
    kind: "new_lead",
    sourceKey,
    name,
    phone,
    email,
    message: p.message,
    fields: p.fields ?? {},
    consent: p.consent_text ? { text: p.consent_text, pageUrl: p.page_url } : undefined,
  };
}

/** Mock provider inbound (simulator / e2e). Same shape as a minimal Twilio/Resend message. */
export const MockInbound = z.object({
  id: z.string().min(1),
  channel: z.enum(["sms", "whatsapp", "email"]),
  from: z.string(),
  to: z.string(),
  body: z.string(),
  subject: z.string().optional(),
  name: z.string().optional(),
});

export function normalizeMock(payload: unknown): NormalizedEvent {
  const parsed = MockInbound.safeParse(payload);
  if (!parsed.success) return { kind: "ignored", reason: "invalid mock payload" };
  const m = parsed.data;
  const norm = m.channel === "email" ? normalizeEmail : normalizePhone;
  const from = norm(m.from);
  const to = norm(m.to);
  if (!from || !to) return { kind: "ignored", reason: "invalid from/to" };
  return {
    kind: "inbound_message",
    channel: m.channel,
    from,
    to,
    body: m.body,
    providerMessageId: m.id,
    subject: m.subject,
    senderName: m.name,
  };
}
