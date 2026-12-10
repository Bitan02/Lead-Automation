import type { TenantTx } from "@repo/db";
import type { schema } from "@repo/db";
import type { CalendarAdapter } from "@repo/integrations";
import type { ConversationState } from "@repo/shared";
import type { Cause } from "../state-machine";

export type Lead = typeof schema.leads.$inferSelect;
export type Conversation = typeof schema.conversations.$inferSelect;
export type AgentSettings = typeof schema.agentSettings.$inferSelect;
export type Question = NonNullable<(typeof schema.qualificationConfigs.$inferSelect)["questions"]>[number];
export type BookingRule = typeof schema.bookingRules.$inferSelect;

export type HandoffReason =
  "requested_human" | "anger" | "legal" | "medical" | "low_confidence" | "unanswerable" | "budget" | "error";

/** Everything a tool may touch during one agent turn. Tools write through `tx` (tenant RLS). */
export interface ToolContext {
  tx: TenantTx;
  orgId: string;
  now: Date;
  businessTz: string;
  leadTz: string;
  conversation: Conversation;
  lead: Lead;
  settings: AgentSettings;
  questions: Question[];
  calendar: CalendarAdapter;
  /** Our key for that calendar (appointments.calendar_key). */
  calendarKey: string;
  /** Test chat from the dashboard: book on a private mock calendar, schedule nothing. */
  sandbox?: boolean;
  /** Current state; tools read it and record causes, the runner applies them. */
  state: ConversationState;
  causes: Cause[];
  /** Text the reply may quote facts from (KB snippets, slot labels, tool results). */
  facts: string[];
  handoff?: { reason: HandoffReason; detail?: string };
  /** Set when this turn offered (new) times: the lead hasn't seen them, so none can be booked yet. */
  offeredThisTurn?: boolean;
  /** Start times (UTC) of the slots offered before this turn: the lead has seen these. */
  shownBefore?: string[];
}

export type ToolResult = Record<string, unknown>;
