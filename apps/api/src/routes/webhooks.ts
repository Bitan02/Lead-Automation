import { createHash } from "node:crypto";
import { and, eq, schema, type Database } from "@repo/db";
import {
  normalizeLead,
  verifyCalcomSignature,
  verifyHmacSha256,
  verifySvixSignature,
  verifyTwilioSignature,
} from "@repo/integrations";
import type { Producer } from "@repo/queue";
import { decryptSecret, type KeyRing } from "@repo/shared/crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "../plugins/errors";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface WebhookDeps {
  db: Database;
  producer: Producer;
  keyRing: KeyRing;
  publicApiUrl: string;
  twilioAuthToken?: string;
  resendWebhookSecret?: string;
  mockEnabled: boolean;
}

interface StoreArgs {
  provider: string;
  providerEventId: string;
  eventType: string;
  payload: unknown;
  headers?: Record<string, string>;
  organizationId?: string;
}

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const unauthorized = () => new HttpError(401, "invalid_signature", "Webhook signature is invalid");

/**
 * Inbound webhooks (ADR-0004): verify, store the raw event, enqueue, answer fast. No business logic
 * here; the ingest worker does that. A redelivery hits the unique (provider, provider_event_id)
 * index and is acknowledged without a second job. If enqueueing fails after the insert, the row
 * stays `received` and the worker's sweeper re-enqueues it.
 */
export const webhookRoutes =
  (deps: WebhookDeps): FastifyPluginAsync =>
  async (app) => {
    // Keep the exact bytes: signatures are computed over the raw body.
    app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
      req.rawBody = body as string;
      try {
        done(null, body ? JSON.parse(body as string) : {});
      } catch {
        done(new HttpError(400, "invalid_json", "Body is not valid JSON"), undefined);
      }
    });
    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (req, body, done) => {
        req.rawBody = body as string;
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      },
    );

    async function store(a: StoreArgs): Promise<{ id: string; duplicate: boolean }> {
      const inserted = await deps.db.withSystem((tx) =>
        tx
          .insert(schema.webhookEvents)
          .values({
            provider: a.provider,
            providerEventId: a.providerEventId,
            eventType: a.eventType,
            payload: a.payload as object,
            headers: a.headers ?? {},
            organizationId: a.organizationId,
          })
          .onConflictDoNothing({
            target: [schema.webhookEvents.provider, schema.webhookEvents.providerEventId],
          })
          .returning({ id: schema.webhookEvents.id }),
      );
      const row = inserted[0];
      if (!row) return { id: "", duplicate: true };
      try {
        await deps.producer.ingest(row.id);
      } catch (err) {
        // Stored is what matters; the sweeper will enqueue it.
        app.log.warn({ err, webhookEventId: row.id }, "ingest enqueue failed; sweeper will retry");
      }
      return { id: row.id, duplicate: false };
    }

    function twilioParams(req: FastifyRequest): Record<string, string> {
      const params = (req.body ?? {}) as Record<string, string>;
      if (!deps.twilioAuthToken) throw new HttpError(503, "not_configured", "Twilio is not configured");
      const url = new URL(req.url, deps.publicApiUrl).toString();
      const sig = req.headers["x-twilio-signature"];
      if (
        !verifyTwilioSignature(deps.twilioAuthToken, url, params, typeof sig === "string" ? sig : undefined)
      ) {
        throw unauthorized();
      }
      return params;
    }

    const twiml = (reply: FastifyReply) => reply.type("text/xml").send(EMPTY_TWIML);

    app.post("/webhooks/twilio/inbound", { schema: { hide: true } }, async (req, reply) => {
      const p = twilioParams(req);
      if (!p.MessageSid) throw new HttpError(400, "invalid_payload", "MessageSid missing");
      await store({
        provider: "twilio",
        providerEventId: `in:${p.MessageSid}`,
        eventType: "inbound",
        payload: p,
      });
      return twiml(reply);
    });

    app.post("/webhooks/twilio/status", { schema: { hide: true } }, async (req, reply) => {
      const p = twilioParams(req);
      if (!p.MessageSid || !p.MessageStatus)
        throw new HttpError(400, "invalid_payload", "MessageSid missing");
      await store({
        provider: "twilio",
        providerEventId: `status:${p.MessageSid}:${p.MessageStatus}`,
        eventType: "status",
        payload: p,
      });
      return twiml(reply);
    });

    app.post("/webhooks/resend", { schema: { hide: true } }, async (req, reply) => {
      if (!deps.resendWebhookSecret) throw new HttpError(503, "not_configured", "Resend is not configured");
      const h = (name: string) => {
        const v = req.headers[name];
        return typeof v === "string" ? v : undefined;
      };
      const id = h("svix-id");
      const ok = verifySvixSignature(
        deps.resendWebhookSecret,
        { id, timestamp: h("svix-timestamp"), signature: h("svix-signature") },
        req.rawBody ?? "",
      );
      if (!ok || !id) throw unauthorized();
      const type = (req.body as { type?: string } | undefined)?.type ?? "unknown";
      await store({ provider: "resend", providerEventId: id, eventType: type, payload: req.body });
      return reply.status(200).send({ ok: true });
    });

    /**
     * Lead capture. `form` and `widget` sources are public (rate limit + honeypot); `webhook` sources
     * must sign the body: `X-Signature: sha256=<hex HMAC-SHA256 of the raw body>`.
     * Dedupe: `Idempotency-Key` header if given, else a hash of the body.
     */
    app.post<{ Params: { publicKey: string } }>(
      "/webhooks/leads/:publicKey",
      { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const [source] = await deps.db.withSystem((tx) =>
          tx
            .select()
            .from(schema.leadSources)
            .where(
              and(
                eq(schema.leadSources.publicKey, req.params.publicKey),
                eq(schema.leadSources.active, true),
              ),
            )
            .limit(1),
        );
        if (!source) throw new HttpError(404, "not_found", "Lead source not found");

        if (source.kind === "webhook") {
          if (!source.secretCiphertext || !source.dekCiphertext || !source.keyVersion) {
            throw new HttpError(401, "no_secret", "This lead source has no signing secret configured");
          }
          const secret = decryptSecret(
            deps.keyRing,
            {
              ciphertext: source.secretCiphertext,
              wrappedDek: source.dekCiphertext,
              keyVersion: source.keyVersion,
            },
            `lead_source:${source.id}`,
          );
          const sig = req.headers["x-signature"];
          if (!verifyHmacSha256(secret, req.rawBody ?? "", typeof sig === "string" ? sig : undefined)) {
            throw unauthorized();
          }
        }

        // Validate the shape now so the caller gets a useful 422 (the worker re-normalizes anyway).
        const normalized = normalizeLead(source.publicKey, req.body);
        if (normalized.kind === "ignored" && normalized.reason !== "honeypot") {
          throw new HttpError(422, "invalid_lead", normalized.reason);
        }
        if (normalized.kind === "ignored") return reply.status(202).send({ ok: true }); // silently drop bots

        const key = req.headers["idempotency-key"];
        const eventId =
          typeof key === "string" && key.length > 0 && key.length <= 200
            ? `key:${key}`
            : `sha256:${createHash("sha256")
                .update(req.rawBody ?? "")
                .digest("hex")}`;
        const r = await store({
          provider: `lead:${source.id}`,
          providerEventId: eventId,
          eventType: "new_lead",
          payload: req.body,
          organizationId: source.organizationId,
        });
        return reply.status(202).send({ ok: true, duplicate: r.duplicate });
      },
    );

    // Cal.com booking changes. One URL per connection; signed with the secret we gave Cal.com.
    app.post<{ Params: { integrationId: string } }>(
      "/webhooks/calcom/:integrationId",
      { schema: { hide: true }, config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const id = req.params.integrationId;
        if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, "not_found", "Not found");
        const [row] = await deps.db.withSystem((tx) =>
          tx
            .select()
            .from(schema.integrations)
            .where(and(eq(schema.integrations.id, id), eq(schema.integrations.provider, "calcom")))
            .limit(1),
        );
        if (!row?.secretCiphertext || !row.dekCiphertext || row.keyVersion === null)
          throw new HttpError(404, "not_found", "Not found");
        const { webhookSecret } = JSON.parse(
          decryptSecret(
            deps.keyRing,
            { ciphertext: row.secretCiphertext, wrappedDek: row.dekCiphertext, keyVersion: row.keyVersion },
            `integration:${row.id}`,
          ),
        ) as { webhookSecret?: string };
        const sig = req.headers["x-cal-signature-256"];
        if (
          !webhookSecret ||
          !verifyCalcomSignature(webhookSecret, req.rawBody ?? "", typeof sig === "string" ? sig : undefined)
        )
          throw unauthorized();
        const body = (req.body ?? {}) as { triggerEvent?: string; payload?: { uid?: string } };
        // Cal.com sends a ping when the webhook is created/tested; nothing to store.
        if (!body.triggerEvent || !body.payload?.uid) return reply.status(200).send({ ok: true });
        const r = await store({
          provider: `calcom:${row.id}`,
          providerEventId: `${body.triggerEvent}:${body.payload.uid}`,
          eventType: body.triggerEvent,
          payload: body,
          organizationId: row.organizationId,
        });
        return reply.status(200).send({ ok: true, duplicate: r.duplicate });
      },
    );

    if (deps.mockEnabled) {
      /** Simulated inbound message from the mock provider (same path as real webhooks). */
      app.post("/webhooks/mock/inbound", { schema: { hide: true } }, async (req, reply) => {
        const body = req.body as { id?: unknown } | undefined;
        if (typeof body?.id !== "string" || !body.id)
          throw new HttpError(400, "invalid_payload", "id is required");
        const r = await store({
          provider: "mock",
          providerEventId: `in:${body.id}`,
          eventType: "inbound",
          payload: body,
        });
        return reply.status(200).send({ ok: true, duplicate: r.duplicate });
      });
    }
  };
