/** Domain constants shared by the database schema, API, worker and agent. */

export const CHANNELS = ["sms", "whatsapp", "email"] as const;
export type Channel = (typeof CHANNELS)[number];

export const CONVERSATION_STATES = [
  "NEW",
  "ENGAGED",
  "QUALIFYING",
  "QUALIFIED",
  "BOOKING",
  "BOOKED",
  "NURTURE",
  "DISQUALIFIED",
  "HANDOFF",
  "OPTED_OUT",
] as const;
export type ConversationState = (typeof CONVERSATION_STATES)[number];

export const MEMBER_ROLES = ["owner", "admin", "agent_viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const MESSAGE_STATUSES = [
  "received",
  "queued",
  "sending",
  "sent",
  "delivered",
  "failed",
  "unknown",
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const APPOINTMENT_STATUSES = [
  "pending",
  "confirmed",
  "cancelled",
  "rescheduled",
  "no_show",
  "completed",
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
