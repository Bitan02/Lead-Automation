import { describe, expect, it } from "vitest";
import {
  hmacSha256Hex,
  svixSignature,
  twilioSignature,
  verifyBearer,
  verifyHmacSha256,
  verifySvixSignature,
  verifyTwilioSignature,
} from "../signatures";

describe("Twilio signature", () => {
  // Worked example from https://www.twilio.com/docs/usage/security#validating-requests
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675310",
    Digits: "1234",
    From: "+14158675310",
    To: "+18005551212",
  };

  it("matches Twilio's documented test vector", () => {
    expect(twilioSignature("12345", url, params)).toBe("L/OH5YylLD5NRKLltdqwSvS0BnU=");
  });

  it("is independent of param insertion order", () => {
    const reversed = Object.fromEntries(Object.entries(params).reverse());
    expect(verifyTwilioSignature("12345", url, reversed, "L/OH5YylLD5NRKLltdqwSvS0BnU=")).toBe(true);
  });

  it("rejects tampering, a wrong token, a different URL, or a missing header", () => {
    expect(
      verifyTwilioSignature("12345", url, { ...params, Digits: "9" }, "L/OH5YylLD5NRKLltdqwSvS0BnU="),
    ).toBe(false);
    expect(verifyTwilioSignature("54321", url, params, "L/OH5YylLD5NRKLltdqwSvS0BnU=")).toBe(false);
    expect(
      verifyTwilioSignature("12345", url.replace("foo=1", "foo=2"), params, "L/OH5YylLD5NRKLltdqwSvS0BnU="),
    ).toBe(false);
    expect(verifyTwilioSignature("12345", url, params, undefined)).toBe(false);
  });
});

describe("Svix (Resend) signature", () => {
  // Worked example from https://docs.svix.com/receiving/verifying-payloads/how-manual
  const secret = "whsec_plJ3nmyCDGBKInavdOK15jsl";
  const id = "msg_loFOjxBNrRLzqYUf";
  const ts = "1731705121";
  const body = '{"event_type":"ping","data":{"success":true}}';

  it("matches the documented test vector", () => {
    expect(svixSignature(secret, id, ts, body)).toBe("rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=");
  });

  it("accepts any matching v1 entry within the time window", () => {
    const header =
      "v1,bm9ldHUjKzFob2VudXRob2VodWUzMjRvdWVvdW9ldQo= v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=";
    expect(verifySvixSignature(secret, { id, timestamp: ts, signature: header }, body, Number(ts) + 60)).toBe(
      true,
    );
  });

  it("rejects old timestamps (replay), tampered bodies, and other versions", () => {
    const sig = "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=";
    expect(verifySvixSignature(secret, { id, timestamp: ts, signature: sig }, body, Number(ts) + 301)).toBe(
      false,
    );
    expect(verifySvixSignature(secret, { id, timestamp: ts, signature: sig }, body + " ", Number(ts))).toBe(
      false,
    );
    expect(
      verifySvixSignature(
        secret,
        { id, timestamp: ts, signature: sig.replace("v1", "v2") },
        body,
        Number(ts),
      ),
    ).toBe(false);
    expect(verifySvixSignature(secret, { id, timestamp: ts }, body, Number(ts))).toBe(false);
  });
});

describe("lead-source webhook auth", () => {
  it("verifies HMAC-SHA256 with or without the sha256= prefix", () => {
    const sig = hmacSha256Hex("s3cret", '{"a":1}');
    expect(verifyHmacSha256("s3cret", '{"a":1}', `sha256=${sig}`)).toBe(true);
    expect(verifyHmacSha256("s3cret", '{"a":1}', sig.toUpperCase())).toBe(true);
    expect(verifyHmacSha256("s3cret", '{"a":2}', sig)).toBe(false);
    expect(verifyHmacSha256("s3cret", '{"a":1}', undefined)).toBe(false);
  });

  it("verifies bearer tokens", () => {
    expect(verifyBearer("tok", "Bearer tok")).toBe(true);
    expect(verifyBearer("tok", "Bearer tok2")).toBe(false);
    expect(verifyBearer("tok", "tok")).toBe(false);
  });
});
