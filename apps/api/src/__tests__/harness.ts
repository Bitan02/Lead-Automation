import { Producer } from "@repo/queue";
import { generateKey, parseKeyRing } from "@repo/shared/crypto";
import { Redis } from "ioredis";

export const TEST_TWILIO_TOKEN = "twilio-test-token";
export const TEST_RESEND_SECRET = `whsec_${Buffer.from("resend-test-secret-32-bytes-long!").toString("base64")}`;
export const PUBLIC_API_URL = "https://api.example.test";
export const testKeyRing = parseKeyRing(`1:${generateKey()}`, 1);
export const TEST_STATE_SECRET = "oauth-state-test-secret-0123456789";

/** Stand-in for Google's OAuth endpoints; tests swap `handler` and read `calls`. */
export const fakeGoogle = {
  calls: [] as Array<{ url: string; body: string }>,
  handler: (_url: string, _body: string): Response => new Response("{}", { status: 500 }),
  fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? String(init.body) : "";
    fakeGoogle.calls.push({ url, body });
    return fakeGoogle.handler(url, body);
  }) as typeof fetch,
};

/** Queue and webhook dependencies for buildServer() in integration tests. */
export function pipelineDeps(redisUrl: string) {
  const queueRedis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const producer = new Producer(queueRedis);
  return {
    producer,
    keyRing: testKeyRing,
    webhooks: {
      publicApiUrl: PUBLIC_API_URL,
      twilioAuthToken: TEST_TWILIO_TOKEN,
      resendWebhookSecret: TEST_RESEND_SECRET,
      mockEnabled: true,
    },
    integrations: {
      stateSecret: TEST_STATE_SECRET,
      google: { clientId: "test-google-client", clientSecret: "test-google-secret" },
      fetch: fakeGoogle.fetch,
    },
    async close() {
      await producer.close();
      queueRedis.disconnect();
    },
  };
}
