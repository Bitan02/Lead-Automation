import { describe, expect, it } from "vitest";
import { mentionsSlot } from "../evals/run";

describe("eval: mentionsSlot", () => {
  const label = "Mon Dec 14, 12:30 PM CST";
  it("accepts natural rewordings of the same day and time", () => {
    expect(mentionsSlot("I have Mon Dec 14 at 12:30 PM CST, or later", label)).toBe(true);
    expect(mentionsSlot("How about Monday, December 14 at 12:30pm?", label)).toBe(true);
    expect(mentionsSlot("Mon Dec 14, 12:30 PM CST works", label)).toBe(true);
    expect(mentionsSlot("Tue Dec 15 at 9 AM", "Tue Dec 15, 9:00 AM CST")).toBe(true);
  });
  it("rejects a different day or time", () => {
    expect(mentionsSlot("I have Dec 14 at 1:30 PM", label)).toBe(false);
    expect(mentionsSlot("I have Dec 15 at 12:30 PM", label)).toBe(false);
    expect(mentionsSlot("Dec 14 at 12:30 AM", label)).toBe(false);
    expect(mentionsSlot("a team member will follow up", label)).toBe(false);
  });
});
