import { RetryableError } from "@repo/shared";
import { describe, expect, it } from "vitest";
import { jitterBackoff } from "../queues";

describe("jitterBackoff", () => {
  it("honours a provider's Retry-After", () => {
    expect(jitterBackoff(3, "jitter", new RetryableError("429", { retryAfterMs: 12_345 }))).toBe(12_345);
  });
  it("stays within the exponential ceiling", () => {
    for (let attempt = 1; attempt <= 12; attempt++) {
      const d = jitterBackoff(attempt, "jitter", new Error("x")) as number;
      expect(d).toBeGreaterThanOrEqual(250);
      expect(d).toBeLessThanOrEqual(Math.max(250, Math.min(600_000, 2_000 * 2 ** (attempt - 1))));
    }
  });
});
