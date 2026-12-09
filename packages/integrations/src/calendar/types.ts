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
}

export interface CalendarAdapter {
  readonly name: string;
  /** Busy intervals on the calendar between from and to (UTC instants). */
  freeBusy(calendarKey: string, from: Date, to: Date): Promise<Interval[]>;
  /** Creating the same event id twice returns the existing event. */
  createEvent(e: CalendarEvent): Promise<{ eventId: string }>;
  cancelEvent(calendarKey: string, eventId: string): Promise<void>;
  /** Our own event by id, if it exists (a retry finding the event it created before). */
  findEvent(calendarKey: string, eventId: string): Promise<{ eventId: string } | null>;
}
