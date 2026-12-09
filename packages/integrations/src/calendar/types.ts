export interface Interval {
  start: Date;
  end: Date;
}

export interface CalendarEvent {
  /** Our appointment id: providers that accept client ids make the create idempotent. */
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
}
