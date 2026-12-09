import type { CalendarAdapter, CalendarEvent, Interval } from "./types";

/**
 * In-memory calendar. Busy blocks come from fixtures (tests, evals, the integration's config);
 * events it creates are busy too. Our own appointments are subtracted by the slot engine from the
 * database, so the mock doesn't need to survive restarts.
 */
export class MockCalendar implements CalendarAdapter {
  readonly name = "mock";
  private readonly events = new Map<string, CalendarEvent>();
  readonly calls: Array<{ op: string; key: string }> = [];

  constructor(private readonly fixtures: (calendarKey: string) => Interval[] = () => []) {}

  /** Test hook: someone else books this interval on the calendar (e.g. between offer and booking). */
  block(calendarKey: string, start: Date, end: Date) {
    this.events.set(`ext-${this.events.size}`, {
      id: `ext-${this.events.size}`,
      calendarKey,
      start,
      end,
      title: "busy",
    });
  }

  async freeBusy(calendarKey: string, from: Date, to: Date): Promise<Interval[]> {
    this.calls.push({ op: "freeBusy", key: calendarKey });
    const all = [
      ...this.fixtures(calendarKey),
      ...[...this.events.values()].filter((e) => e.calendarKey === calendarKey),
    ];
    return all.filter((b) => b.start < to && b.end > from).map((b) => ({ start: b.start, end: b.end }));
  }

  async createEvent(e: CalendarEvent) {
    this.calls.push({ op: "createEvent", key: e.calendarKey });
    if (!this.events.has(e.id)) this.events.set(e.id, e);
    return { eventId: e.id };
  }

  async cancelEvent(_calendarKey: string, eventId: string) {
    this.calls.push({ op: "cancelEvent", key: _calendarKey });
    this.events.delete(eventId);
  }

  async findEvent(calendarKey: string, eventId: string) {
    const e = this.events.get(eventId);
    return e && e.calendarKey === calendarKey ? { eventId } : null;
  }

  /** Test helper: events currently on a calendar. */
  eventsOn(calendarKey: string): CalendarEvent[] {
    return [...this.events.values()].filter((e) => e.calendarKey === calendarKey && e.title !== "busy");
  }
}
