import { describe, expect, it } from "vitest";
import { computeSlots, type SlotRule } from "../slots";

const weekday = [{ start: "09:00", end: "17:00" }];
const rule: SlotRule = {
  id: "rule-1",
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 15,
  workingHours: { "1": weekday, "2": weekday, "3": weekday, "4": weekday, "5": weekday },
  minNoticeMin: 120,
  maxDaysAhead: 14,
};
const TZ = "America/Chicago";

describe("computeSlots", () => {
  it("offers the first free slot on each of the next working days, labelled in the lead's zone", () => {
    // Monday 2026-12-14 08:00 Chicago (14:00 UTC)
    const slots = computeSlots({
      rule,
      businessTz: TZ,
      leadTz: "America/New_York",
      busy: [],
      now: new Date("2026-12-14T14:00:00Z"),
    });
    expect(slots.map((s) => s.id)).toEqual(["s_1", "s_2", "s_3"]);
    // Notice is 2 h: earliest 10:00 Chicago on Monday.
    expect(slots[0]!.startUtc).toBe("2026-12-14T16:00:00.000Z");
    expect(slots[0]!.label).toBe("Mon Dec 14, 11:00 AM EST");
    expect(slots[1]!.startUtc).toBe("2026-12-15T15:00:00.000Z");
    expect(slots[2]!.startUtc).toBe("2026-12-16T15:00:00.000Z");
  });

  it("skips weekends and busy time including the buffer", () => {
    // Friday 2026-12-18 16:00 Chicago: too late for Friday; next is Monday.
    const now = new Date("2026-12-18T22:00:00Z");
    const busy = [{ start: new Date("2026-12-21T15:00:00Z"), end: new Date("2026-12-21T15:30:00Z") }]; // Mon 9:00-9:30
    const [first] = computeSlots({ rule, businessTz: TZ, leadTz: TZ, busy, now });
    // 9:00 busy; 9:30 is free of the block itself (buffer is after OUR meeting, block ends 9:30).
    expect(first!.startUtc).toBe("2026-12-21T15:30:00.000Z");
    expect(first!.label).toBe("Mon Dec 21, 9:30 AM CST");
  });

  it("keeps the local working hour across a DST change", () => {
    // Before and after the US spring-forward (2027-03-14).
    const before = computeSlots({
      rule,
      businessTz: TZ,
      leadTz: TZ,
      busy: [],
      now: new Date("2027-03-12T12:00:00Z"),
      count: 1,
    });
    const after = computeSlots({
      rule,
      businessTz: TZ,
      leadTz: TZ,
      busy: [],
      now: new Date("2027-03-15T12:00:00Z"),
      count: 1,
    });
    expect(before[0]!.label).toMatch(/9:00 AM CST/);
    expect(after[0]!.label).toMatch(/9:00 AM CDT/);
    expect(before[0]!.startUtc.slice(11, 16)).toBe("15:00");
    expect(after[0]!.startUtc.slice(11, 16)).toBe("14:00");
  });

  it("respects the horizon and an explicit window", () => {
    const now = new Date("2026-12-14T14:00:00Z");
    const slots = computeSlots({
      rule,
      businessTz: TZ,
      leadTz: TZ,
      busy: [],
      now,
      from: new Date("2026-12-17T00:00:00Z"),
      to: new Date("2026-12-18T00:00:00Z"),
    });
    expect(slots.every((s) => s.startUtc.startsWith("2026-12-17"))).toBe(true);
    expect(
      computeSlots({
        rule: { ...rule, maxDaysAhead: 0 },
        businessTz: TZ,
        leadTz: TZ,
        busy: [],
        now: new Date("2026-12-14T23:00:00Z"),
      }),
    ).toEqual([]);
  });
});
