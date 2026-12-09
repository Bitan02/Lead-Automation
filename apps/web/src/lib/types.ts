/** Shapes returned by the API (dates arrive as ISO strings). */

export type Stage =
  | "NEW"
  | "ENGAGED"
  | "QUALIFYING"
  | "QUALIFIED"
  | "BOOKING"
  | "BOOKED"
  | "NURTURE"
  | "DISQUALIFIED"
  | "HANDOFF"
  | "OPTED_OUT";

export type Channel = "sms" | "whatsapp" | "email";

export interface Me {
  user: { id: string; name: string; email: string };
  organization: {
    id: string;
    name: string;
    slug: string;
    timezone: string;
    monthlyLlmBudgetCents: number;
    onboardedAt: string | null;
  };
  role: string;
}

export interface Conversation {
  id: string;
  channel: Channel;
  state: Stage;
  control: "ai" | "human";
  version: number;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  updatedAt: string;
  lead: { id: string; name: string | null; phone: string | null; email: string | null; optedOut: boolean };
}

export interface Message {
  id: string;
  direction: "in" | "out";
  channel: Channel;
  author: "lead" | "ai" | "human" | "system";
  body: string;
  subject: string | null;
  status: string;
  errorCode: string | null;
  createdAt: string;
}

export interface AgentRun {
  id: string;
  trigger: string;
  provider: string;
  model: string;
  promptVersion: string;
  stateBefore: Stage;
  stateAfter: Stage | null;
  outcome: string | null;
  confidence: number | null;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  latencyMs: number | null;
  output: Record<string, unknown> | null;
  guardrailResults: Array<Record<string, unknown>>;
  error: string | null;
  traceId: string | null;
  createdAt: string;
  tools: Array<{ name: string; input: unknown; output: unknown; status: string; latencyMs: number | null }>;
}

export interface Lead {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  stage: Stage;
  sourceId: string | null;
  sourceName: string | null;
  fields: Record<string, unknown>;
  optedOut: boolean;
  crmContactId: string | null;
  createdAt: string;
}

export interface LeadDetail extends Lead {
  timezone: string | null;
  conversations: Array<{
    id: string;
    channel: Channel;
    state: Stage;
    control: "ai" | "human";
    updatedAt: string;
  }>;
  appointments: Array<{ id: string; startsAt: string; endsAt: string; status: string; meetingType: string }>;
}

export interface Page<T> {
  items: T[];
  nextBefore: string | null;
}

export interface Question {
  key: string;
  prompt: string;
  type: "text" | "number" | "enum" | "date" | "boolean";
  options?: string[];
  required: boolean;
  disqualifyIf?: { op: string; value: unknown };
}

export interface AgentSettings {
  businessName: string;
  businessSummary: string;
  tone: string;
  discloseAi: boolean;
  hardRules: string[];
  quietHours: { start: string; end: string; replyGraceMinutes: number };
  smsMaxChars: number;
  handoffConfidenceThreshold: number;
  handoffNotifyEmails: string[];
}

export interface BookingRule {
  id?: string;
  meetingType: string;
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  workingHours: Partial<
    Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", Array<{ start: string; end: string }>>
  >;
  minNoticeMin: number;
  maxDaysAhead: number;
}

export interface Settings {
  organization: { name: string; timezone: string; monthlyLlmBudgetCents: number; onboardedAt: string | null };
  agent: AgentSettings | null;
  questions: Question[];
  bookingRule: BookingRule | null;
  followUps: {
    sequenceId: string | null;
    active: boolean;
    steps: Array<{ delayMinutes: number; templateHint: string }>;
  };
  knowledge: Array<{ id: string; title: string; body: string; updatedAt: string }>;
  channels: Array<{ channel: string; address: string }>;
  leadSources: Array<{ id: string; kind: string; name: string; publicKey: string; active: boolean }>;
}

export interface Integration {
  id: string;
  kind: "calendar" | "crm" | "messaging" | "email";
  provider: string;
  status: "connected" | "error" | "disconnected";
  accountEmail: string | null;
  calendarId: string | null;
  eventTypeId: number | null;
  portalId: number | null;
  pipelineId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Analytics {
  from: string;
  to: string;
  timezone: string;
  leads: number;
  firstResponse: {
    answered: number;
    medianSeconds: number | null;
    p90Seconds: number | null;
    within60sPct: number | null;
  };
  funnel: { leads: number; replied: number; qualified: number; booked: number };
  handoffs: Array<{ reason: string; count: number }>;
  ai: { runs: number; costUsd: number; monthSpentUsd: number; monthBudgetUsd: number };
  daily: Array<{ day: string; leads: number; booked: number }>;
  bySource: Array<{ source: string; leads: number }>;
}
