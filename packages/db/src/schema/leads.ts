import { APPOINTMENT_STATUSES, CHANNELS, CONVERSATION_STATES, MESSAGE_STATUSES } from "@repo/shared";
import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, real, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, pk, tenantPolicies, tstz, updatedAt } from "./_helpers";
import { organizations, users } from "./auth";
import { bookingRules, leadSources } from "./settings";

const orgFk = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

export const leads = pgTable(
  "leads",
  {
    id: pk(),
    organizationId: orgFk(),
    sourceId: uuid("source_id").references(() => leadSources.id, { onDelete: "set null" }),
    name: text("name"),
    /** E.164 */
    phone: text("phone_e164"),
    email: text("email"),
    timezone: text("timezone"),
    tzConfidence: text("tz_confidence", { enum: ["confirmed", "inferred", "default"] })
      .notNull()
      .default("default"),
    fields: jsonb("fields").$type<Record<string, unknown>>().notNull().default({}),
    stage: text("stage", { enum: CONVERSATION_STATES }).notNull().default("NEW"),
    crmContactId: text("crm_contact_id"),
    /** The lead's deal in the CRM, once it qualifies. */
    crmDealId: text("crm_deal_id"),
    optedOutAt: tstz("opted_out_at"),
    /** The dashboard's test chat: never messaged, synced, counted or listed. */
    isSandbox: boolean("is_sandbox").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("leads_org_phone_uq")
      .on(t.organizationId, t.phone)
      .where(sql`${t.phone} is not null`),
    uniqueIndex("leads_org_email_uq")
      .on(t.organizationId, sql`lower(${t.email})`)
      .where(sql`${t.email} is not null`),
    index("leads_org_stage_idx").on(t.organizationId, t.stage),
    index("leads_org_created_idx").on(t.organizationId, t.createdAt),
    ...tenantPolicies(t.organizationId, "leads"),
  ],
);

export interface OfferedSlot {
  id: string;
  startUtc: string;
  endUtc: string;
  label: string;
  bookingRuleId: string;
}

export const conversations = pgTable(
  "conversations",
  {
    id: pk(),
    organizationId: orgFk(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: CHANNELS }).notNull(),
    state: text("state", { enum: CONVERSATION_STATES }).notNull().default("NEW"),
    /** State to return to when staff hands a HANDOFF conversation back to the AI. */
    stateBeforeHandoff: text("state_before_handoff", { enum: CONVERSATION_STATES }),
    control: text("control", { enum: ["ai", "human"] })
      .notNull()
      .default("ai"),
    /** Optimistic lock: incremented on every committed agent run or staff action. */
    version: integer("version").notNull().default(0),
    offeredSlots: jsonb("offered_slots").$type<OfferedSlot[]>().notNull().default([]),
    offeredSlotsExpireAt: tstz("offered_slots_expire_at"),
    lastInboundAt: tstz("last_inbound_at"),
    lastOutboundAt: tstz("last_outbound_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One thread per lead per channel: concurrent ingests can't fork a conversation.
    uniqueIndex("conversations_lead_channel_uq").on(t.leadId, t.channel),
    index("conversations_org_updated_idx").on(t.organizationId, t.updatedAt),
    ...tenantPolicies(t.organizationId, "conversations"),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: pk(),
    organizationId: orgFk(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    channel: text("channel", { enum: CHANNELS }).notNull(),
    author: text("author", { enum: ["lead", "ai", "human", "system"] }).notNull(),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    /** Email only. */
    subject: text("subject"),
    providerId: text("provider_id"),
    status: text("status", { enum: MESSAGE_STATUSES }).notNull(),
    errorCode: text("error_code"),
    /** Inbound only: set when an agent run has consumed this message. */
    processedAt: tstz("processed_at"),
    agentRunId: uuid("agent_run_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("messages_channel_provider_uq")
      .on(t.channel, t.providerId)
      .where(sql`${t.providerId} is not null`),
    index("messages_conversation_created_idx").on(t.conversationId, t.createdAt),
    index("messages_unprocessed_idx")
      .on(t.conversationId)
      .where(sql`${t.direction} = 'in' and ${t.processedAt} is null`),
    ...tenantPolicies(t.organizationId, "messages"),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: pk(),
    organizationId: orgFk(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: ["inbound", "new_lead", "follow_up", "reminder", "sandbox"] }).notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptVersion: text("prompt_version").notNull(),
    stateBefore: text("state_before", { enum: CONVERSATION_STATES }).notNull(),
    stateAfter: text("state_after", { enum: CONVERSATION_STATES }),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    /** Cost in millionths of a US dollar. */
    costMicros: integer("cost_micros").notNull().default(0),
    latencyMs: integer("latency_ms"),
    confidence: real("confidence"),
    outcome: text("outcome", {
      enum: ["replied", "handoff", "guardrail_blocked", "error", "skipped", "opted_out"],
    }),
    output: jsonb("output").$type<Record<string, unknown>>(),
    guardrailResults: jsonb("guardrail_results")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    error: text("error"),
    traceId: text("trace_id"),
    createdAt: createdAt(),
    finishedAt: tstz("finished_at"),
  },
  (t) => [
    index("agent_runs_conversation_idx").on(t.conversationId, t.createdAt),
    index("agent_runs_org_created_idx").on(t.organizationId, t.createdAt),
    ...tenantPolicies(t.organizationId, "agent_runs"),
  ],
);

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: pk(),
    organizationId: orgFk(),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    name: text("name").notNull(),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    status: text("status", { enum: ["ok", "error", "rejected"] }).notNull(),
    latencyMs: integer("latency_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    index("tool_calls_run_idx").on(t.agentRunId, t.seq),
    ...tenantPolicies(t.organizationId, "tool_calls"),
  ],
);

export const handoffs = pgTable(
  "handoffs",
  {
    id: pk(),
    organizationId: orgFk(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    reason: text("reason", {
      enum: [
        "requested_human",
        "anger",
        "legal",
        "medical",
        "low_confidence",
        "unanswerable",
        "budget",
        "error",
        "staff_takeover",
      ],
    }).notNull(),
    detail: text("detail"),
    assignedUserId: uuid("assigned_user_id").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: tstz("resolved_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("handoffs_org_open_idx")
      .on(t.organizationId)
      .where(sql`${t.resolvedAt} is null`),
    ...tenantPolicies(t.organizationId, "handoffs"),
  ],
);

export const consentRecords = pgTable(
  "consent_records",
  {
    id: pk(),
    organizationId: orgFk(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: CHANNELS }).notNull(),
    action: text("action", { enum: ["granted", "revoked"] }).notNull(),
    /** Where it came from: form URL, keyword, staff action. */
    source: text("source").notNull(),
    /** Exact consent text shown, or the message id of the STOP keyword. */
    evidence: text("evidence"),
    at: tstz("at").notNull().defaultNow(),
  },
  (t) => [
    index("consent_lead_idx").on(t.leadId, t.at),
    ...tenantPolicies(t.organizationId, "consent_records"),
  ],
);

export const appointments = pgTable(
  "appointments",
  {
    id: pk(),
    organizationId: orgFk(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
    bookingRuleId: uuid("booking_rule_id")
      .notNull()
      .references(() => bookingRules.id, { onDelete: "restrict" }),
    /** The calendar this slot lives on; part of the no-overlap constraint. */
    calendarKey: text("calendar_key").notNull(),
    startsAt: tstz("starts_at").notNull(),
    endsAt: tstz("ends_at").notNull(),
    leadTimezone: text("lead_timezone").notNull(),
    status: text("status", { enum: APPOINTMENT_STATUSES }).notNull().default("pending"),
    providerEventId: text("provider_event_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    rescheduledFromId: uuid("rescheduled_from_id"),
    /** The meeting logged in the CRM for this appointment. */
    crmMeetingId: text("crm_meeting_id"),
    cancelReason: text("cancel_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("appointments_idempotency_uq").on(t.idempotencyKey),
    index("appointments_org_starts_idx").on(t.organizationId, t.startsAt),
    // The no-overlap EXCLUDE constraint is added in a custom migration (drizzle can't express it).
    ...tenantPolicies(t.organizationId, "appointments"),
  ],
);

export const scheduledJobs = pgTable(
  "scheduled_jobs",
  {
    id: pk(),
    organizationId: orgFk(),
    conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id").references(() => appointments.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["follow_up", "reminder_24h", "reminder_1h", "quiet_hours_release"],
    }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    runAt: tstz("run_at").notNull(),
    status: text("status", { enum: ["scheduled", "enqueued", "done", "cancelled", "failed"] })
      .notNull()
      .default("scheduled"),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("scheduled_jobs_dedupe_uq").on(t.dedupeKey),
    index("scheduled_jobs_due_idx")
      .on(t.runAt)
      .where(sql`${t.status} = 'scheduled'`),
    ...tenantPolicies(t.organizationId, "scheduled_jobs"),
  ],
);
