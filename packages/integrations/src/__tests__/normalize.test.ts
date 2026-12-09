import { describe, expect, it } from "vitest";
import { classifyKeyword } from "../keywords";
import {
  normalizeLead,
  normalizeMock,
  normalizeResend,
  normalizeTwilioInbound,
  normalizeTwilioStatus,
  stripQuotedReply,
} from "../inbound/normalize";
import { normalizeEmail, normalizePhone } from "../phone";

describe("keywords", () => {
  it.each([
    ["STOP", "opt_out"],
    ["stop", "opt_out"],
    [" Stop. ", "opt_out"],
    ["UNSUBSCRIBE!", "opt_out"],
    ["cancel", "opt_out"],
    ["stop all", "opt_out"],
    ["START", "opt_in"],
    ["unstop", "opt_in"],
    ["help", "help"],
    ["Please cancel my appointment", null],
    ["don't stop me now", null],
    ["Stop texting me", null],
    ["yes please", null],
  ])("%j -> %s", (body, expected) => {
    expect(classifyKeyword(body)).toBe(expected);
  });
});

describe("phone and email", () => {
  it("normalizes to E.164", () => {
    expect(normalizePhone("(512) 555-0100")).toBe("+15125550100");
    expect(normalizePhone("whatsapp:+447911123456")).toBe("+447911123456");
    expect(normalizePhone("12")).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
  it("extracts and lowercases email addresses", () => {
    expect(normalizeEmail("Jane Doe <Jane@Acme.com>")).toBe("jane@acme.com");
    expect(normalizeEmail("not-an-email")).toBeNull();
  });
});

describe("Twilio normalizers", () => {
  it("parses inbound SMS and WhatsApp", () => {
    expect(
      normalizeTwilioInbound({ MessageSid: "SM1", From: "+15125550111", To: "+15125550100", Body: "hi" }),
    ).toMatchObject({
      kind: "inbound_message",
      channel: "sms",
      from: "+15125550111",
    });
    expect(
      normalizeTwilioInbound({
        MessageSid: "SM2",
        From: "whatsapp:+15125550111",
        To: "whatsapp:+15125550100",
        Body: "hi",
        ProfileName: "Jo",
      }),
    ).toMatchObject({ channel: "whatsapp", senderName: "Jo" });
    expect(normalizeTwilioInbound({ From: "+15125550111" }).kind).toBe("ignored");
  });

  it("maps delivery statuses and ignores transient ones", () => {
    expect(
      normalizeTwilioStatus({ MessageSid: "SM1", MessageStatus: "undelivered", ErrorCode: "30003" }),
    ).toMatchObject({
      kind: "status_update",
      status: "failed",
      errorCode: "30003",
    });
    expect(normalizeTwilioStatus({ MessageSid: "SM1", MessageStatus: "sending" }).kind).toBe("ignored");
  });
});

describe("Resend normalizer", () => {
  it("parses email.received with a fetched body and strips the quoted reply", () => {
    const e = normalizeResend(
      {
        type: "email.received",
        data: { email_id: "em_1", from: "Sam Lee <sam@x.com>", to: ["leads@acme.test"], subject: "Re: hi" },
      },
      "Tuesday works.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Acme wrote:\n> Hi Sam",
    );
    expect(e).toMatchObject({
      kind: "inbound_message",
      channel: "email",
      from: "sam@x.com",
      body: "Tuesday works.",
      senderName: "Sam Lee",
    });
  });
  it("maps bounces to failed", () => {
    expect(normalizeResend({ type: "email.bounced", data: { email_id: "em_2" } })).toMatchObject({
      status: "failed",
    });
  });
  it("strips quoted lines", () => {
    expect(stripQuotedReply("ok\n> old")).toBe("ok");
  });
});

describe("lead normalizer", () => {
  it("accepts a lead with a phone and consent", () => {
    expect(
      normalizeLead("src", {
        first_name: "Ana",
        last_name: "Diaz",
        phone: "512-555-0123",
        consent_text: "I agree to texts",
      }),
    ).toMatchObject({
      kind: "new_lead",
      name: "Ana Diaz",
      phone: "+15125550123",
      consent: { text: "I agree to texts" },
    });
  });
  it("rejects honeypot submissions and leads without contact info", () => {
    expect(normalizeLead("src", { phone: "5125550123", website: "spam.biz" }).kind).toBe("ignored");
    expect(normalizeLead("src", { name: "No Contact" }).kind).toBe("ignored");
  });
  it("parses mock inbound", () => {
    expect(
      normalizeMock({ id: "m1", channel: "sms", from: "5125550111", to: "+15125550100", body: "hi" }),
    ).toMatchObject({
      from: "+15125550111",
    });
  });
});
