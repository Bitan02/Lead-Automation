import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  inet,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, pk, tenantPolicies, tstz, updatedAt } from "./_helpers";
import { organizations } from "./auth";

const orgFk = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

/** Transactional outbox: side effects that leave our system, written in the same tx as the state change. */
export const outbox = pgTable(
  "outbox",
  {
    id: pk(),
    organizationId: orgFk(),
    kind: text("kind", { enum: ["send_message", "crm_upsert", "calendar_write", "notify_staff"] }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status", { enum: ["pending", "dispatched", "done", "dead"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    availableAt: tstz("available_at").notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("outbox_idempotency_uq").on(t.idempotencyKey),
    index("outbox_pending_idx")
      .on(t.availableAt)
      .where(sql`${t.status} = 'pending'`),
    ...tenantPolicies(t.organizationId, "outbox"),
  ],
);

/** Raw inbound webhooks, stored before any processing so they can be replayed. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: pk(),
    /** Null until the event is routed to a tenant. */
    organizationId: uuid("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    eventType: text("event_type"),
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    payload: jsonb("payload").notNull(),
    status: text("status", { enum: ["received", "processed", "failed", "ignored"] })
      .notNull()
      .default("received"),
    error: text("error"),
    receivedAt: createdAt(),
    processedAt: tstz("processed_at"),
  },
  (t) => [
    uniqueIndex("webhook_events_provider_event_uq").on(t.provider, t.providerEventId),
    index("webhook_events_org_received_idx").on(t.organizationId, t.receivedAt),
    ...tenantPolicies(t.organizationId, "webhook_events"),
  ],
);

/** Append-only record of staff actions. app_user may insert and read, never update or delete. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: pk(),
    organizationId: orgFk(),
    actorUserId: uuid("actor_user_id"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    diff: jsonb("diff").$type<Record<string, unknown>>(),
    ip: inet("ip"),
    at: createdAt(),
  },
  (t) => [
    index("audit_log_org_at_idx").on(t.organizationId, t.at),
    pgPolicy("audit_log_tenant_read", {
      for: "select",
      to: "app_user",
      using: sql`${t.organizationId} = current_org_id()`,
    }),
    pgPolicy("audit_log_tenant_insert", {
      for: "insert",
      to: "app_user",
      withCheck: sql`${t.organizationId} = current_org_id()`,
    }),
    pgPolicy("audit_log_system_access", {
      for: "all",
      to: "app_system",
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/** Monthly usage counters for budget caps (cheap to check on every agent run). */
export const usageLedger = pgTable(
  "usage_ledger",
  {
    id: pk(),
    organizationId: orgFk(),
    /** YYYY-MM in UTC */
    period: text("period").notNull(),
    llmCostMicros: bigint("llm_cost_micros", { mode: "number" }).notNull().default(0),
    llmRuns: integer("llm_runs").notNull().default(0),
    messagesSent: integer("messages_sent").notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("usage_ledger_org_period_uq").on(t.organizationId, t.period),
    ...tenantPolicies(t.organizationId, "usage_ledger"),
  ],
);

/**
 * What the mock messaging provider "sent" (dev, e2e and the simulator). Lets tests and the
 * simulator UI see outbound messages without a real provider, and backs mock reconciliation.
 */
export const mockMessages = pgTable(
  "mock_messages",
  {
    id: pk(),
    organizationId: orgFk(),
    providerId: text("provider_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    channel: text("channel", { enum: ["sms", "whatsapp", "email"] }).notNull(),
    to: text("to_address").notNull(),
    from: text("from_address").notNull(),
    subject: text("subject"),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("mock_messages_org_created_idx").on(t.organizationId, t.createdAt),
    index("mock_messages_idempotency_idx").on(t.organizationId, t.idempotencyKey),
    ...tenantPolicies(t.organizationId, "mock_messages"),
  ],
);
