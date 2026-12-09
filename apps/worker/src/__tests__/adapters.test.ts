import type { Database } from "@repo/db";
import { describe, expect, it } from "vitest";
import { createMessaging } from "../adapters";
import { loadWorkerEnv } from "../env";

const base = {
  DATABASE_URL: "postgres://a:b@localhost/x",
  DATABASE_SYSTEM_URL: "postgres://a:b@localhost/x",
  ENCRYPTION_KEYS: "1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  ENCRYPTION_ACTIVE_KEY_VERSION: "1",
};
const db = {} as Database;

describe("createMessaging", () => {
  it("defaults to the mock everywhere", () => {
    const m = createMessaging(loadWorkerEnv(base), db);
    expect(m.adapterFor("sms").name).toBe("mock");
    expect(m.adapterFor("email").name).toBe("mock");
    expect(m.providerHandlesKeywords("sms")).toBe(false);
    expect(m.statusCallbackUrl("sms")).toBeUndefined();
  });

  it("uses Twilio and Resend when configured", () => {
    const m = createMessaging(
      loadWorkerEnv({
        ...base,
        MESSAGING_PROVIDER: "twilio",
        TWILIO_ACCOUNT_SID: "AC1",
        TWILIO_AUTH_TOKEN: "t",
        EMAIL_PROVIDER: "resend",
        RESEND_API_KEY: "re_x",
        PUBLIC_API_URL: "https://api.example.com",
      }),
      db,
    );
    expect(m.adapterFor("whatsapp").name).toBe("twilio");
    expect(m.adapterFor("email").name).toBe("resend");
    expect(m.providerHandlesKeywords("sms")).toBe(true);
    expect(m.providerHandlesKeywords("whatsapp")).toBe(false);
    expect(m.statusCallbackUrl("sms")).toBe("https://api.example.com/webhooks/twilio/status");
    expect(m.fetchInboundEmail).toBeTypeOf("function");
  });

  it("fails fast when a real provider has no keys", () => {
    expect(() => createMessaging(loadWorkerEnv({ ...base, MESSAGING_PROVIDER: "twilio" }), db)).toThrow(
      /TWILIO_ACCOUNT_SID/,
    );
    expect(() => createMessaging(loadWorkerEnv({ ...base, EMAIL_PROVIDER: "resend" }), db)).toThrow(
      /RESEND_API_KEY/,
    );
  });
});
