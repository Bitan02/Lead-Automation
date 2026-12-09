import type { Channel, MessageStatus } from "@repo/shared";

/** Provider-neutral inbound events, produced from stored webhook payloads by the ingest worker. */
export type NormalizedEvent =
  | {
      kind: "inbound_message";
      channel: Channel;
      /** E.164 phone or lowercased email. */
      from: string;
      /** Our address (routes to the tenant via channel_addresses). */
      to: string;
      body: string;
      providerMessageId: string;
      senderName?: string;
      subject?: string;
    }
  | {
      kind: "status_update";
      channel: Channel;
      providerMessageId: string;
      status: Extract<MessageStatus, "sent" | "delivered" | "failed">;
      errorCode?: string;
    }
  | {
      kind: "new_lead";
      sourceKey: string;
      name?: string;
      phone?: string;
      email?: string;
      message?: string;
      fields: Record<string, unknown>;
      consent?: { text: string; pageUrl?: string };
    }
  | { kind: "ignored"; reason: string };
