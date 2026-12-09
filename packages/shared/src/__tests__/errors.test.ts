import { describe, expect, it } from "vitest";
import { backoffWithJitter } from "../errors";

describe("backoffWithJitter", () => {
  it("grows exponentially and stays under the cap", () => {
    expect(backoffWithJitter(1, 1000, 60_000, () => 0.999)).toBe(999);
    expect(backoffWithJitter(4, 1000, 60_000, () => 0.999)).toBe(7992);
    expect(backoffWithJitter(20, 1000, 60_000, () => 0.999)).toBe(59_940);
  });
  it("is jittered down to zero", () => {
    expect(backoffWithJitter(5, 1000, 60_000, () => 0)).toBe(0);
  });
});
