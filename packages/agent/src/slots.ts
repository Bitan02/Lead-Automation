import type { Interval } from "@repo/integrations";
import { DateTime } from "luxon";

export interface SlotRule {
  id: string;
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  /** "0" = Sunday ... "6" = Saturday, times in the business time zone. */
  workingHours: Record<string, Array<{ start: string; end: string }>>;
  minNoticeMin: number;
  maxDaysAhead: number;
}

export interface Slot {
  id: string;
  startUtc: string;
  endUtc: string;
  /** In the lead's time zone, zone named: "Tue Dec 15, 2:00 PM CST". */
  label: string;
  bookingRuleId: string;
}

export interface SlotQuery {
  rule: SlotRule;
  businessTz: string;
  leadTz: string;
  busy: Interval[];
  now: Date;
  /** Restrict to this window (UTC), still inside the rule's notice and horizon. */
  from?: Date;
  to?: Date;
  /** How many to offer. */
  count?: number;
  stepMin?: number;
  /**
   * Bookable starts from a provider that owns availability (Cal.com). Replaces working hours;
   * notice, horizon, the window and our own busy times still apply.
   */
  candidates?: Interval[];
}

/**
 * Free slots per the booking rule. Working hours are evaluated as wall-clock times in the business
 * zone on each calendar day (so a DST change moves the UTC instant, not the local hour). Buffers
 * must also be free. Offers spread over different days: the first free slot of each day first.
 * Phase 4 adds property-based DST tests across zones.
 */
export function computeSlots(q: SlotQuery): Slot[] {
  const { rule } = q;
  const step = q.stepMin ?? 30;
  const count = q.count ?? 3;
  const earliest = DateTime.fromJSDate(q.now).plus({ minutes: rule.minNoticeMin });
  const horizon = DateTime.fromJSDate(q.now).plus({ days: rule.maxDaysAhead });
  const lo = q.from && q.from > earliest.toJSDate() ? DateTime.fromJSDate(q.from) : earliest;
  const hi = q.to && q.to < horizon.toJSDate() ? DateTime.fromJSDate(q.to) : horizon;
  const busy = q.busy.map((b) => ({ s: b.start.getTime(), e: b.end.getTime() }));
  const free = (s: number, e: number) => !busy.some((b) => b.s < e && b.e > s);

  const perDay: Slot[][] = [];
  let day = lo.setZone(q.businessTz).startOf("day");
  const lastDay = hi.setZone(q.businessTz).startOf("day");
  const push = (into: Slot[], s: DateTime, e: DateTime) =>
    into.push({
      id: "",
      startUtc: s.toUTC().toISO()!,
      endUtc: e.toUTC().toISO()!,
      label: formatSlotLabel(s.toJSDate(), q.leadTz),
      bookingRuleId: rule.id,
    });
  if (q.candidates) {
    const byDay = new Map<string, Slot[]>();
    for (const c of [...q.candidates].sort((a, b) => a.start.getTime() - b.start.getTime())) {
      const s = DateTime.fromJSDate(c.start);
      const e = c.end > c.start ? DateTime.fromJSDate(c.end) : s.plus({ minutes: rule.durationMin });
      if (s < lo || e > hi) continue;
      if (
        !free(
          s.minus({ minutes: rule.bufferBeforeMin }).toMillis(),
          e.plus({ minutes: rule.bufferAfterMin }).toMillis(),
        )
      )
        continue;
      const k = s.setZone(q.businessTz).toISODate()!;
      if (!byDay.has(k)) byDay.set(k, []);
      push(byDay.get(k)!, s, e);
    }
    perDay.push(...byDay.values());
  }
  while (!q.candidates && day <= lastDay) {
    const windows = rule.workingHours[String(day.weekday % 7)] ?? [];
    const daySlots: Slot[] = [];
    for (const w of windows) {
      const [sh, sm] = w.start.split(":").map(Number);
      const [eh, em] = w.end.split(":").map(Number);
      const winStart = day.set({ hour: sh!, minute: sm!, second: 0, millisecond: 0 });
      const winEnd = day.set({ hour: eh!, minute: em!, second: 0, millisecond: 0 });
      for (let s = winStart; s.plus({ minutes: rule.durationMin }) <= winEnd; s = s.plus({ minutes: step })) {
        const e = s.plus({ minutes: rule.durationMin });
        if (s < lo || e > hi) continue;
        const guardS = s.minus({ minutes: rule.bufferBeforeMin }).toMillis();
        const guardE = e.plus({ minutes: rule.bufferAfterMin }).toMillis();
        if (!free(guardS, guardE)) continue;
        push(daySlots, s, e);
      }
    }
    if (daySlots.length) perDay.push(daySlots);
    day = day.plus({ days: 1 });
  }

  const picked: Slot[] = [];
  for (let round = 0; picked.length < count && perDay.some((d) => d.length > round); round++) {
    for (const d of perDay) {
      if (picked.length >= count) break;
      const s = d[round === 0 ? 0 : Math.min(round * 4, d.length - 1)];
      if (s && !picked.includes(s)) picked.push(s);
    }
  }
  picked.sort((a, b) => a.startUtc.localeCompare(b.startUtc));
  return picked.map((s, i) => ({ ...s, id: `s_${i + 1}` }));
}

export function formatSlotLabel(at: Date, tz: string): string {
  return DateTime.fromJSDate(at, { zone: tz }).toFormat("ccc LLL d, h:mm a ZZZZ");
}

export function isValidZone(tz: string): boolean {
  return DateTime.now().setZone(tz).isValid;
}
