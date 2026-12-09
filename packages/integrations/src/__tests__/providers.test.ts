import { RetryableError } from "@repo/shared";
import { describe, expect, it } from "vitest";
import { FatalError, UnknownOutcomeError } from "../errors";
import { htmlToText, ResendAdapter } from "../messaging/resend";
import { TwilioAdapter } from "../messaging/twilio";
import type { OutboundMessage } from "../messaging/types";

interface Call {
  url: string;
  init: RequestInit;
}

/** A scripted fetch: each call takes the next response (or throws the next error). */
function fakeFetch(...script: Array<Response | Error>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = script.shift();
    if (!next) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const netError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

const sms: OutboundMessage = {
  idempotencyKey: "msg-1",
  channel: "sms",
  to: "+15125550111",
  from: "+15125550100",
  body: "Hi Ana, thanks for reaching out!",
  statusCallbackUrl: "https://api.example.test/webhooks/twilio/status",
  organizationId: "org",
};

describe("TwilioAdapter", () => {
  const make = (...script: Array<Response | Error>) => {
    const f = fakeFetch(...script);
    return { a: new TwilioAdapter({ accountSid: "AC123", authToken: "tok", fetch: f.impl }), calls: f.calls };
  };

  it("posts the documented form fields with basic auth", async () => {
    const { a, calls } = make(json(201, { sid: "SM1", status: "queued" }));
    expect(await a.send(sms)).toEqual({ providerId: "SM1", status: "queued" });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    const form = new URLSearchParams(calls[0]!.init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      To: "+15125550111",
      From: "+15125550100",
      Body: sms.body,
      StatusCallback: sms.statusCallbackUrl,
    });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from("AC123:tok").toString("base64")}`,
    );
  });

  it("prefixes WhatsApp addresses", async () => {
    const { a, calls } = make(json(201, { sid: "SM2", status: "queued" }));
    await a.send({ ...sms, channel: "whatsapp" });
    const form = new URLSearchParams(calls[0]!.init.body as string);
    expect(form.get("To")).toBe("whatsapp:+15125550111");
    expect(form.get("From")).toBe("whatsapp:+15125550100");
  });

  it("classifies failures: 429 retry (with Retry-After), 400 fatal, 500/timeout unknown, refused retry", async () => {
    const r429 = make(json(429, {}, { "retry-after": "7" }));
    await expect(r429.a.send(sms)).rejects.toMatchObject({ name: "RetryableError", retryAfterMs: 7000 });
    await expect(
      make(json(400, { code: 21211, message: "Invalid 'To' Phone Number" })).a.send(sms),
    ).rejects.toBeInstanceOf(FatalError);
    await expect(make(json(500, {})).a.send(sms)).rejects.toBeInstanceOf(UnknownOutcomeError);
    await expect(make(netError("ECONNRESET")).a.send(sms)).rejects.toBeInstanceOf(UnknownOutcomeError);
    await expect(make(netError("ECONNREFUSED")).a.send(sms)).rejects.toBeInstanceOf(RetryableError);
  });

  it("lookupSent finds a recent matching message and ignores old or different ones", async () => {
    const since = new Date("2026-12-09T10:00:00Z");
    const messages = [
      {
        sid: "SMold",
        status: "delivered",
        to: sms.to,
        from: sms.from,
        body: sms.body,
        date_created: "Mon, 07 Dec 2026 10:00:00 +0000",
      },
      {
        sid: "SMother",
        status: "sent",
        to: sms.to,
        from: sms.from,
        body: "different",
        date_created: "Wed, 09 Dec 2026 10:00:05 +0000",
      },
      {
        sid: "SMhit",
        status: "sent",
        to: sms.to,
        from: sms.from,
        body: sms.body,
        date_created: "Wed, 09 Dec 2026 10:00:03 +0000",
      },
    ];
    const { a, calls } = make(json(200, { messages }));
    expect(await a.lookupSent(sms, since)).toEqual({ providerId: "SMhit", status: "sent" });
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("To")).toBe(sms.to);
    expect(url.searchParams.get("From")).toBe(sms.from);

    const none = make(json(200, { messages: [messages[0]] }));
    expect(await none.a.lookupSent(sms, since)).toBeNull();
  });
});

describe("ResendAdapter", () => {
  const email: OutboundMessage = {
    ...sms,
    channel: "email",
    to: "ana@example.com",
    from: "leads@acme.test",
    subject: "Your inquiry",
  };
  const make = (...script: Array<Response | Error>) => {
    const f = fakeFetch(...script);
    return { a: new ResendAdapter({ apiKey: "re_test", fetch: f.impl }), calls: f.calls };
  };

  it("sends with an Idempotency-Key equal to our message id", async () => {
    const { a, calls } = make(json(200, { id: "em_1" }));
    expect(await a.send(email)).toEqual({ providerId: "em_1", status: "sent" });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(headers["idempotency-key"]).toBe("msg-1");
    expect(headers.authorization).toBe("Bearer re_test");
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      from: email.from,
      to: [email.to],
      subject: "Your inquiry",
      text: email.body,
    });
  });

  it("treats every ambiguous failure as a safe retry (idempotent provider)", async () => {
    await expect(make(json(500, {})).a.send(email)).rejects.toBeInstanceOf(RetryableError);
    await expect(make(netError("ECONNRESET")).a.send(email)).rejects.toBeInstanceOf(RetryableError);
    await expect(
      make(json(409, { name: "concurrent_idempotent_requests" })).a.send(email),
    ).rejects.toBeInstanceOf(RetryableError);
    await expect(make(json(422, { name: "validation_error" })).a.send(email)).rejects.toBeInstanceOf(
      FatalError,
    );
  });

  it("fetches received email bodies, falling back to HTML", async () => {
    const t = make(json(200, { text: "Tuesday works" }));
    expect(await t.a.fetchInboundEmail("em_9")).toBe("Tuesday works");
    expect(t.calls[0]!.url).toBe("https://api.resend.com/emails/receiving/em_9");
    const h = make(json(200, { text: null, html: "<p>Tuesday &amp; Wed</p><blockquote>old</blockquote>" }));
    expect(await h.a.fetchInboundEmail("em_10")).toBe("Tuesday & Wed");
  });

  it("htmlToText strips tags and scripts", () => {
    expect(htmlToText("<div>Hi<br>there</div><script>x()</script>")).toBe("Hi\nthere");
  });
});
