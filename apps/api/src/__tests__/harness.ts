import { Producer } from "@repo/queue";
import { generateKey, parseKeyRing } from "@repo/shared/crypto";
import { Redis } from "ioredis";

export const TEST_TWILIO_TOKEN = "twilio-test-token";
export const TEST_RESEND_SECRET = `whsec_${Buffer.from("resend-test-secret-32-bytes-long!").toString("base64")}`;
export const PUBLIC_API_URL = "https://api.example.test";
export const testKeyRing = parseKeyRing(`1:${generateKey()}`, 1);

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
    async close() {
      await producer.close();
      queueRedis.disconnect();
    },
  };
}
