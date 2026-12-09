import type { CrmAdapter, CrmContactInput, CrmMeetingInput, CrmStage } from "./types";

/** In-memory CRM for local runs and tests. Records every write. */
export class MockCrm implements CrmAdapter {
  readonly name = "mock";
  readonly contacts = new Map<string, CrmContactInput & { id: string }>();
  readonly deals = new Map<string, { id: string; contactId: string; name: string; stage: CrmStage }>();
  readonly notes: Array<{ id: string; contactId: string; body: string; at: Date }> = [];
  readonly meetings = new Map<string, CrmMeetingInput & { id: string }>();
  private seq = 0;

  async upsertContact(c: CrmContactInput) {
    const existing = this.contacts.get(c.externalId);
    const id = existing?.id ?? `c_${++this.seq}`;
    this.contacts.set(c.externalId, { ...existing, ...c, id });
    return { contactId: id };
  }

  async upsertDeal(d: { contactId: string; dealId?: string | null; name: string; stage: CrmStage }) {
    const id = d.dealId ?? `d_${++this.seq}`;
    this.deals.set(id, { id, contactId: d.contactId, name: d.name, stage: d.stage });
    return { dealId: id };
  }

  async addNote(n: { contactId: string; body: string; at: Date }) {
    const id = `n_${++this.seq}`;
    this.notes.push({ id, ...n });
    return { noteId: id };
  }

  async upsertMeeting(m: CrmMeetingInput) {
    const id = m.meetingId ?? `m_${++this.seq}`;
    this.meetings.set(id, { ...m, id });
    return { meetingId: id };
  }
}
