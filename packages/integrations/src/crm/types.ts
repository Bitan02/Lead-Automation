/** Our pipeline stages; each CRM connection maps them to its own stage ids. */
export const CRM_STAGES = ["qualified", "booked", "lost"] as const;
export type CrmStage = (typeof CRM_STAGES)[number];

export interface CrmContactInput {
  /** Our lead id: the contact's stable identity in the CRM. */
  externalId: string;
  /** Known CRM id from an earlier sync (fast path). */
  contactId?: string | null;
  email?: string | null;
  phone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Extra values for CRM properties that exist (e.g. lifecycle stage). */
  properties?: Record<string, string>;
}

export interface CrmMeetingInput {
  contactId: string;
  meetingId?: string | null;
  title: string;
  start: Date;
  end: Date;
  outcome: "SCHEDULED" | "RESCHEDULED" | "CANCELED" | "COMPLETED" | "NO_SHOW";
  body?: string;
}

/**
 * CRM sync target. Every method is safe to repeat: contacts upsert by our id, deals and meetings
 * update when an id is known. Notes are append-only, so a retry after an unknown outcome can add
 * a duplicate note (rare; documented).
 */
export interface CrmAdapter {
  readonly name: string;
  upsertContact(c: CrmContactInput): Promise<{ contactId: string }>;
  upsertDeal(d: {
    contactId: string;
    dealId?: string | null;
    name: string;
    stage: CrmStage;
  }): Promise<{ dealId: string }>;
  addNote(n: { contactId: string; body: string; at: Date }): Promise<{ noteId: string }>;
  upsertMeeting(m: CrmMeetingInput): Promise<{ meetingId: string }>;
}
