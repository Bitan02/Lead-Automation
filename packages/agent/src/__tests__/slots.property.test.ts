import fc from "fast-check";
import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { computeSlots, formatSlotLabel, type SlotRule } from "../slots";

/** Zones with DST in both hemispheres, a 30-minute DST shift, DST at midnight, and no DST. */
const ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "Europe/London",
  "America/Santiago",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
];

/** Times near the 2027 US, EU and southern-hemisphere transitions, plus anywhere in 2027. */
const instants = fc.oneof(
  fc
    .constantFrom(
      "2027-03-14T06:00:00Z",
      "2027-11-07T05:00:00Z",
      "2027-03-28T00:30:00Z",
      "2027-04-04T02:00:00Z",
      "2027-10-03T15:00:00Z",
    )
    .chain((iso) =>
      fc
        .integer({ min: -3 * 86_400, max: 3 * 86_400 })
        .map((s) => new Date(new Date(iso).getTime() + s * 1000)),
    ),
  fc.date({
    min: new Date("2027-01-01T00:00:00Z"),
    max: new Date("2027-12-31T00:00:00Z"),
    noInvalidDate: true,
  }),
);

const hhmm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Windows on 30-minute boundaries, including ones that cover the small-hours DST changes. */
const windows = fc
  .tuple(fc.integer({ min: 0, max: 44 }), fc.integer({ min: 2, max: 20 }))
  .map(([a, len]) => ({
    start: hhmm(a * 30),
    end: hhmm(Math.min(48, a + len) * 30 === 1440 ? 1439 : Math.min(48, a + len) * 30),
  }));

const rules = fc.record({
  durationMin: fc.constantFrom(15, 30, 45, 60),
  bufferBeforeMin: fc.constantFrom(0, 10, 15),
  bufferAfterMin: fc.constantFrom(0, 15),
  minNoticeMin: fc.constantFrom(0, 60, 120, 1440),
  maxDaysAhead: fc.integer({ min: 1, max: 21 }),
  days: fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }),
  window: windows,
});

const busyFrom = (now: Date) =>
  fc.array(
    fc.tuple(fc.integer({ min: 0, max: 20 * 24 * 4 }), fc.integer({ min: 1, max: 12 })).map(([q, len]) => ({
      start: new Date(now.getTime() + q * 15 * 60_000),
      end: new Date(now.getTime() + (q + len) * 15 * 60_000),
    })),
    { maxLength: 15 },
  );

const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

describe("computeSlots properties", () => {
  it("every offered slot is valid in every zone, across DST changes", () => {
    let runs = 0;
    let withSlots = 0;
    let nearDst = 0;
    fc.assert(
      fc.property(
        fc.constantFrom(...ZONES),
        fc.constantFrom(...ZONES),
        rules,
        instants.chain((now) => busyFrom(now).map((busy) => ({ now, busy }))),
        fc.integer({ min: 1, max: 5 }),
        (businessTz, leadTz, r, { now, busy }, count) => {
          const rule: SlotRule = {
            id: "r",
            durationMin: r.durationMin,
            bufferBeforeMin: r.bufferBeforeMin,
            bufferAfterMin: r.bufferAfterMin,
            minNoticeMin: r.minNoticeMin,
            maxDaysAhead: r.maxDaysAhead,
            workingHours: Object.fromEntries(r.days.map((d) => [String(d), [r.window]])),
          };
          const slots = computeSlots({ rule, businessTz, leadTz, busy, now, count });
          runs++;
          if (slots.length) withSlots++;
          if (
            slots.some(
              (s) =>
                DateTime.fromISO(s.startUtc, { zone: businessTz }).offset !==
                DateTime.fromJSDate(now, { zone: businessTz }).offset,
            )
          )
            nearDst++;
          expect(slots.length).toBeLessThanOrEqual(count);
          expect(slots.map((s) => s.id)).toEqual(slots.map((_, i) => `s_${i + 1}`));
          const starts = slots.map((s) => Date.parse(s.startUtc));
          expect([...starts].sort((a, b) => a - b)).toEqual(starts);
          expect(new Set(starts).size).toBe(starts.length);

          for (const s of slots) {
            const start = Date.parse(s.startUtc);
            const end = Date.parse(s.endUtc);
            // Real elapsed duration, even when the meeting spans a DST change.
            expect(end - start).toBe(rule.durationMin * 60_000);
            // Notice and horizon.
            expect(start).toBeGreaterThanOrEqual(now.getTime() + rule.minNoticeMin * 60_000);
            expect(end).toBeLessThanOrEqual(now.getTime() + rule.maxDaysAhead * 86_400_000);
            // Starts on a working day, inside the window, by the business's wall clock.
            const local = DateTime.fromMillis(start, { zone: businessTz });
            expect(r.days).toContain(local.weekday % 7);
            const m = local.hour * 60 + local.minute;
            expect(m).toBeGreaterThanOrEqual(minutesOf(r.window.start));
            expect(m).toBeLessThan(minutesOf(r.window.end));
            // Never overlaps busy time, buffers included.
            const gs = start - rule.bufferBeforeMin * 60_000;
            const ge = end + rule.bufferAfterMin * 60_000;
            expect(busy.some((b) => b.start.getTime() < ge && b.end.getTime() > gs)).toBe(false);
            // The label is that instant in the lead's zone.
            expect(s.label).toBe(formatSlotLabel(new Date(start), leadTz));
          }
        },
      ),
      { numRuns: 400 },
    );
    // Guard against a vacuous property: most runs must offer slots, and some must cross a DST change.
    expect(withSlots / runs).toBeGreaterThan(0.5);
    expect(nearDst).toBeGreaterThan(10);
  });

  it("labels name the zone abbreviation in effect on that date", () => {
    expect(formatSlotLabel(new Date("2027-03-13T15:00:00Z"), "America/New_York")).toBe(
      "Sat Mar 13, 10:00 AM EST",
    );
    expect(formatSlotLabel(new Date("2027-03-15T14:00:00Z"), "America/New_York")).toBe(
      "Mon Mar 15, 10:00 AM EDT",
    );
  });
});
