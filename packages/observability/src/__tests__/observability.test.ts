import { describe, expect, it } from "vitest";
import { injectTraceContext, startObservability, withSpan } from "../index";

describe("observability", () => {
  it("is a no-op when disabled", async () => {
    delete process.env.OTEL_ENABLED;
    const o = await startObservability("test");
    await expect(o.shutdown()).resolves.toBeUndefined();
  });

  it("withSpan returns the result and rethrows errors", async () => {
    await expect(withSpan("ok", { a: 1 }, async () => 42)).resolves.toBe(42);
    await expect(withSpan("fail", {}, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });

  it("injectTraceContext returns a plain carrier", () => {
    expect(typeof injectTraceContext()).toBe("object");
  });
});
