import { CONVERSATION_STATES, type ConversationState } from "@repo/shared";
import { describe, expect, it } from "vitest";
import {
  agentRuns,
  canTransition,
  nextState,
  suggestionCause,
  toolsFor,
  TRANSITIONS,
} from "../state-machine";

describe("transitions", () => {
  it.each([
    ["NEW", "first_outbound", "ENGAGED"],
    ["ENGAGED", "lead_replied", "QUALIFYING"],
    ["QUALIFYING", "qualified", "QUALIFIED"],
    ["QUALIFYING", "disqualified", "DISQUALIFIED"],
    ["QUALIFIED", "slots_offered", "BOOKING"],
    ["BOOKING", "slots_offered", "BOOKING"],
    ["BOOKING", "booked", "BOOKED"],
    ["BOOKED", "reschedule", "BOOKING"],
    ["BOOKED", "cancelled", "QUALIFIED"],
    ["NURTURE", "lead_replied", "QUALIFYING"],
    ["DISQUALIFIED", "staff_reopen", "QUALIFYING"],
    ["OPTED_OUT", "opt_in", "ENGAGED"],
    ["BOOKING", "handoff", "HANDOFF"],
    ["QUALIFIED", "opt_out", "OPTED_OUT"],
  ] as const)("%s --%s--> %s", (from, cause, to) => {
    expect(nextState(from, cause)).toBe(to);
    expect(canTransition(from, to, cause)).toBe(true);
  });

  it.each([
    ["NEW", "booked"],
    ["QUALIFYING", "booked"],
    ["ENGAGED", "slots_offered"],
    ["DISQUALIFIED", "qualified"],
    ["BOOKED", "disqualified"],
    ["OPTED_OUT", "lead_replied"],
    ["OPTED_OUT", "handoff"],
    ["HANDOFF", "lead_replied"],
    ["HANDOFF", "handoff"],
  ] as const)("%s has no %s edge", (from, cause) => {
    expect(nextState(from, cause)).toBeNull();
  });

  it("every state except HANDOFF and OPTED_OUT can escalate and opt out", () => {
    for (const s of CONVERSATION_STATES) {
      const open = s !== "HANDOFF" && s !== "OPTED_OUT";
      expect(nextState(s, "handoff") === "HANDOFF").toBe(open);
      expect(nextState(s, "opt_out") === "OPTED_OUT").toBe(open);
    }
  });

  it("every edge mentions only real states", () => {
    for (const t of TRANSITIONS) {
      if (t.from !== "*") expect(CONVERSATION_STATES).toContain(t.from);
      expect(CONVERSATION_STATES).toContain(t.to);
    }
  });

  it("only NURTURE can come from a model suggestion", () => {
    expect(suggestionCause("QUALIFYING", "NURTURE")).toBe("nurture");
    expect(suggestionCause("QUALIFYING", "BOOKED")).toBeNull();
    expect(suggestionCause("BOOKED", "NURTURE")).toBeNull();
    expect(suggestionCause("QUALIFYING", undefined)).toBeNull();
  });
});

describe("tools per state", () => {
  const S = (s: ConversationState) => new Set(toolsFor(s));

  it("booking tools only once qualified", () => {
    for (const s of ["NEW", "ENGAGED", "QUALIFYING", "NURTURE"] as const) {
      expect(S(s).has("book_appointment")).toBe(false);
      expect(S(s).has("get_available_slots")).toBe(false);
      expect(S(s).has("mark_qualified")).toBe(true);
    }
    for (const s of ["QUALIFIED", "BOOKING"] as const) {
      expect(S(s).has("book_appointment")).toBe(true);
      expect(S(s).has("mark_qualified")).toBe(false);
    }
  });

  it("BOOKED can reschedule and cancel but not book a second appointment", () => {
    expect(S("BOOKED")).toEqual(
      new Set([
        "get_business_info",
        "get_available_slots",
        "reschedule_appointment",
        "cancel_appointment",
        "request_human_handoff",
      ]),
    );
  });

  it("DISQUALIFIED only answers and escalates; the agent never runs in HANDOFF or OPTED_OUT", () => {
    expect(S("DISQUALIFIED")).toEqual(new Set(["get_business_info", "request_human_handoff"]));
    expect(toolsFor("HANDOFF")).toEqual([]);
    expect(toolsFor("OPTED_OUT")).toEqual([]);
    expect(agentRuns("HANDOFF")).toBe(false);
    expect(agentRuns("OPTED_OUT")).toBe(false);
    expect(agentRuns("BOOKED")).toBe(true);
  });
});
