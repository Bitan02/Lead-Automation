export interface Interval {
  start: Date;
  end: Date;
}

export interface CalendarEvent {
  /**
   * Stable event id derived from the booking's idempotency key (lowercase hex, valid as a Google
   * Calendar client id). The same booking retried after a rollback reuses it, so it never
   * creates a second event.
   */
  id: string;
  calendarKey: string;
  start: Date;
  end: Date;
  title: string;
  description?: string;
  attendeeEmail?: string;
  attendeeName?: string;
  /** E.164. */
  attendeePhone?: string;
  /** IANA zone of the attendee (Cal.com sends its confirmation in this zone). */
  attendeeTimeZone?: string;
}

export interface CalendarAdapter {
  readonly name: string;
  /** Busy intervals on the calendar between from and to (UTC instants). */
  freeBusy(calendarKey: string, from: Date, to: Date): Promise<Interval[]>;
  /**
   * Providers that own availability (Cal.com: the event type's schedule, notice and buffers)
   * return bookable intervals directly; the slot engine's working hours are then not used.
   */
  availableSlots?(calendarKey: string, from: Date, to: Date): Promise<Interval[]>;
  /** Creating the same event id twice returns the existing event. */
  createEvent(e: CalendarEvent): Promise<{ eventId: string }>;
  cancelEvent(calendarKey: string, eventId: string): Promise<void>;
  /**
   * Our own live event, if it exists (a retry finding the event it created before). `eventId` is
   * our id; the result is the provider's id. Providers that can't look up by our id search the
   * `hint` window.
   */
  findEvent(calendarKey: string, eventId: string, hint?: Interval): Promise<{ eventId: string } | null>;
}
