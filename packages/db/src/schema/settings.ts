import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, pk, tenantPolicies, updatedAt } from "./_helpers";
import { organizations } from "./auth";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

const orgFk = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

/** Connected providers. Secrets are envelope-encrypted (see @repo/shared/crypto). */
export const integrations = pgTable(
  "integrations",
  {
    id: pk(),
    organizationId: orgFk(),
    kind: text("kind", { enum: ["calendar", "crm", "messaging", "email"] }).notNull(),
    provider: text("provider", {
      enum: ["mock", "google", "calcom", "hubspot", "twilio", "resend"],
    }).notNull(),
    status: text("status", { enum: ["connected", "error", "disconnected"] })
      .notNull()
      .default("connected"),
    secretCiphertext: bytea("secret_ciphertext"),
    dekCiphertext: bytea("dek_ciphertext"),
    keyVersion: integer("key_version"),
    /** Non-secret settings (calendar id, from-number, pipeline id, ...). */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("integrations_org_kind_idx").on(t.organizationId, t.kind),
    ...tenantPolicies(t.organizationId, "integrations"),
  ],
);

/** Maps an inbound address (phone number, WhatsApp number, inbound email) to its tenant. */
export const channelAddresses = pgTable(
  "channel_addresses",
  {
    id: pk(),
    organizationId: orgFk(),
    channel: text("channel", { enum: ["sms", "whatsapp", "email"] }).notNull(),
    address: text("address").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("channel_addresses_channel_address_uq").on(t.channel, sql`lower(${t.address})`),
    ...tenantPolicies(t.organizationId, "channel_addresses"),
  ],
);

export const leadSources = pgTable(
  "lead_sources",
  {
    id: pk(),
    organizationId: orgFk(),
    kind: text("kind", { enum: ["form", "widget", "webhook", "inbound"] }).notNull(),
    name: text("name").notNull(),
    /** Public identifier used in form/widget/webhook URLs. */
    publicKey: text("public_key").notNull(),
    /** HMAC secret for generic webhooks (envelope-encrypted). */
    secretCiphertext: bytea("secret_ciphertext"),
    dekCiphertext: bytea("dek_ciphertext"),
    keyVersion: integer("key_version"),
    preferredChannel: text("preferred_channel", { enum: ["sms", "whatsapp", "email"] })
      .notNull()
      .default("sms"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("lead_sources_public_key_uq").on(t.publicKey),
    ...tenantPolicies(t.organizationId, "lead_sources"),
  ],
);

export interface QuietHours {
  start: string; // "21:00" lead local time
  end: string; // "08:00"
  /** Replies to a lead's own message within this many minutes are exempt. */
  replyGraceMinutes: number;
}

export const agentSettings = pgTable(
  "agent_settings",
  {
    organizationId: uuid("organization_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    businessName: text("business_name").notNull(),
    businessSummary: text("business_summary").notNull().default(""),
    tone: text("tone").notNull().default("friendly, concise, professional"),
    discloseAi: boolean("disclose_ai").notNull().default(true),
    hardRules: jsonb("hard_rules").$type<string[]>().notNull().default([]),
    quietHours: jsonb("quiet_hours")
      .$type<QuietHours>()
      .notNull()
      .default({ start: "21:00", end: "08:00", replyGraceMinutes: 5 }),
    smsMaxChars: integer("sms_max_chars").notNull().default(320),
    handoffConfidenceThreshold: integer("handoff_confidence_pct").notNull().default(55),
    handoffNotifyEmails: jsonb("handoff_notify_emails").$type<string[]>().notNull().default([]),
    updatedAt: updatedAt(),
  },
  (t) => [...tenantPolicies(t.organizationId, "agent_settings")],
);

export interface QualificationQuestion {
  key: string;
  prompt: string;
  type: "text" | "number" | "enum" | "date" | "boolean";
  options?: string[];
  required: boolean;
  /** Simple disqualification rule evaluated in code, e.g. { op: "lt", value: 100000 }. */
  disqualifyIf?: { op: "eq" | "neq" | "lt" | "gt" | "in"; value: unknown };
}

export const qualificationConfigs = pgTable(
  "qualification_configs",
  {
    id: pk(),
    organizationId: orgFk(),
    name: text("name").notNull().default("default"),
    questions: jsonb("questions").$type<QualificationQuestion[]>().notNull().default([]),
    active: boolean("active").notNull().default(true),
    updatedAt: updatedAt(),
  },
  (t) => [...tenantPolicies(t.organizationId, "qualification_configs")],
);

export const kbDocuments = pgTable(
  "kb_documents",
  {
    id: pk(),
    organizationId: orgFk(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("kb_documents_org_idx").on(t.organizationId),
    ...tenantPolicies(t.organizationId, "kb_documents"),
  ],
);

export const kbChunks = pgTable(
  "kb_chunks",
  {
    id: pk(),
    organizationId: orgFk(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => kbDocuments.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('english', content)`),
  },
  (t) => [
    index("kb_chunks_tsv_idx").using("gin", t.tsv),
    index("kb_chunks_org_idx").on(t.organizationId),
    ...tenantPolicies(t.organizationId, "kb_chunks"),
  ],
);

export interface WorkingHours {
  /** 0 = Sunday ... 6 = Saturday; times in the organization's timezone. */
  [weekday: string]: Array<{ start: string; end: string }>;
}

export const bookingRules = pgTable(
  "booking_rules",
  {
    id: pk(),
    organizationId: orgFk(),
    meetingType: text("meeting_type").notNull(),
    durationMin: integer("duration_min").notNull().default(30),
    bufferBeforeMin: integer("buffer_before_min").notNull().default(0),
    bufferAfterMin: integer("buffer_after_min").notNull().default(15),
    workingHours: jsonb("working_hours").$type<WorkingHours>().notNull(),
    minNoticeMin: integer("min_notice_min").notNull().default(120),
    maxDaysAhead: integer("max_days_ahead").notNull().default(14),
    calendarIntegrationId: uuid("calendar_integration_id").references(() => integrations.id, {
      onDelete: "set null",
    }),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("booking_rules_org_idx").on(t.organizationId),
    ...tenantPolicies(t.organizationId, "booking_rules"),
  ],
);

export const followUpSequences = pgTable(
  "follow_up_sequences",
  {
    id: pk(),
    organizationId: orgFk(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [...tenantPolicies(t.organizationId, "follow_up_sequences")],
);

export const followUpSteps = pgTable(
  "follow_up_steps",
  {
    id: pk(),
    organizationId: orgFk(),
    sequenceId: uuid("sequence_id")
      .notNull()
      .references(() => followUpSequences.id, { onDelete: "cascade" }),
    stepNo: integer("step_no").notNull(),
    delayMinutes: integer("delay_minutes").notNull(),
    templateHint: text("template_hint").notNull().default(""),
    whatsappTemplateName: text("whatsapp_template_name"),
  },
  (t) => [
    uniqueIndex("follow_up_steps_seq_step_uq").on(t.sequenceId, t.stepNo),
    ...tenantPolicies(t.organizationId, "follow_up_steps"),
  ],
);

export { bytea, tsvector };
