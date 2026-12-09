import type { ConversationState } from "@repo/shared";

/**
 * The conversation state machine (ARCHITECTURE.md section 4). Deterministic and code-owned: the
 * model can only suggest a next state, and only NURTURE moves are taken from suggestions. Every
 * other move happens because a tool succeeded or a guard fired.
 */

export type ToolName =
  | "update_lead_fields"
  | "get_business_info"
  | "mark_qualified"
  | "mark_disqualified"
  | "request_human_handoff"
  | "get_available_slots"
  | "book_appointment"
  | "reschedule_appointment"
  | "cancel_appointment";

/** Why a transition happened; each edge in the table names the causes allowed to take it. */
export type Cause =
  | "first_outbound"
  | "lead_replied"
  | "qualified"
  | "disqualified"
  | "slots_offered"
  | "booked"
  | "reschedule"
  | "cancelled"
  | "nurture"
  | "handoff"
  | "opt_out"
  | "opt_in"
  | "staff_reopen";

const T: Array<[from: ConversationState | "*", to: ConversationState, cause: Cause]> = [
  ["NEW", "ENGAGED", "first_outbound"],
  ["ENGAGED", "QUALIFYING", "lead_replied"],
  ["ENGAGED", "NURTURE", "nurture"],
  ["ENGAGED", "QUALIFIED", "qualified"], // a lead can answer everything in the first reply
  ["NEW", "QUALIFIED", "qualified"],
  ["ENGAGED", "DISQUALIFIED", "disqualified"],
  ["NEW", "DISQUALIFIED", "disqualified"],
  ["QUALIFYING", "QUALIFIED", "qualified"],
  ["QUALIFYING", "DISQUALIFIED", "disqualified"],
  ["QUALIFYING", "NURTURE", "nurture"],
  ["QUALIFIED", "BOOKING", "slots_offered"],
  ["QUALIFIED", "NURTURE", "nurture"],
  ["BOOKING", "BOOKED", "booked"],
  ["BOOKING", "BOOKING", "slots_offered"],
  ["BOOKING", "NURTURE", "nurture"],
  ["BOOKED", "BOOKING", "reschedule"],
  ["BOOKED", "BOOKED", "booked"], // rescheduled straight into a new slot
  ["BOOKED", "QUALIFIED", "cancelled"],
  ["NURTURE", "QUALIFYING", "lead_replied"],
  ["NURTURE", "QUALIFIED", "qualified"],
  ["DISQUALIFIED", "QUALIFYING", "staff_reopen"],
  ["*", "HANDOFF", "handoff"],
  ["*", "OPTED_OUT", "opt_out"],
  ["OPTED_OUT", "ENGAGED", "opt_in"],
];

export const TRANSITIONS: ReadonlyArray<{
  from: ConversationState | "*";
  to: ConversationState;
  cause: Cause;
}> = T.map(([from, to, cause]) => ({ from, to, cause }));

export function canTransition(from: ConversationState, to: ConversationState, cause: Cause): boolean {
  if (from === "OPTED_OUT" && cause !== "opt_in") return false; // nothing but START leaves OPTED_OUT
  if (from === "HANDOFF") return false; // only staff hands back (control change, not a transition here)
  return TRANSITIONS.some((t) => (t.from === from || t.from === "*") && t.to === to && t.cause === cause);
}

/** Next state for a cause, or null if the cause doesn't apply in this state. */
export function nextState(from: ConversationState, cause: Cause): ConversationState | null {
  if (from === "HANDOFF" || (from === "OPTED_OUT" && cause !== "opt_in")) return null;
  const t =
    TRANSITIONS.find((x) => x.from === from && x.cause === cause) ??
    TRANSITIONS.find((x) => x.from === "*" && x.cause === cause);
  return t ? t.to : null;
}

const QUALIFYING_TOOLS: ToolName[] = [
  "update_lead_fields",
  "get_business_info",
  "mark_qualified",
  "mark_disqualified",
  "request_human_handoff",
];
const BOOKING_TOOLS: ToolName[] = [
  "update_lead_fields",
  "get_business_info",
  "request_human_handoff",
  "get_available_slots",
  "book_appointment",
];

const TOOLS: Record<ConversationState, ToolName[]> = {
  NEW: QUALIFYING_TOOLS,
  ENGAGED: QUALIFYING_TOOLS,
  QUALIFYING: QUALIFYING_TOOLS,
  NURTURE: QUALIFYING_TOOLS,
  QUALIFIED: BOOKING_TOOLS,
  BOOKING: BOOKING_TOOLS,
  BOOKED: [
    "get_business_info",
    "get_available_slots",
    "reschedule_appointment",
    "cancel_appointment",
    "request_human_handoff",
  ],
  DISQUALIFIED: ["get_business_info", "request_human_handoff"],
  HANDOFF: [],
  OPTED_OUT: [],
};

/** Tools the model may see and call in a state (checked again at execution). */
export function toolsFor(state: ConversationState): readonly ToolName[] {
  return TOOLS[state];
}

/** States in which the agent never runs. */
export function agentRuns(state: ConversationState): boolean {
  return state !== "HANDOFF" && state !== "OPTED_OUT";
}

/** The only states a model suggestion may move to (everything else is driven by tools/guards). */
export function suggestionCause(from: ConversationState, suggested: string | null | undefined): Cause | null {
  if (suggested === "NURTURE" && canTransition(from, "NURTURE", "nurture")) return "nurture";
  return null;
}
