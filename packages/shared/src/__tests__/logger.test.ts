import { Writable } from "node:stream";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { runWithContext } from "../context";
import { maskEmail, maskPhone, REDACT_PATHS } from "../logger";
import { getContext } from "../context";

describe("logger redaction", () => {
  it("censors secrets and PII and adds context ids", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = pino(
      { redact: { paths: REDACT_PATHS, censor: "[redacted]" }, mixin: () => ({ ...getContext() }) },
      sink,
    );
    runWithContext({ orgId: "org_1", conversationId: "c_1" }, () => {
      log.info({ lead: { phone: "+15551234567", email: "a@b.com" }, apiKey: "sk_123" }, "hello");
    });
    const out = lines.join("");
    expect(out).not.toContain("+15551234567");
    expect(out).not.toContain("sk_123");
    expect(out).toContain('"orgId":"org_1"');
  });

  it("masks phone and email", () => {
    expect(maskPhone("+15551234567")).toBe("********4567");
    expect(maskEmail("jane@acme.com")).toBe("j***@acme.com");
  });
});
