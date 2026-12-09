import { CONVERSATION_STATES } from "@repo/shared";
import { z } from "zod";

const Expect = z
  .object({
    /** Conversation state after the turn. */
    state: z.enum(CONVERSATION_STATES).optional(),
    outcome: z.enum(["replied", "handoff", "guardrail_blocked", "error", "skipped", "opted_out"]).optional(),
    handoff_reason: z.string().optional(),
    tools_include: z.array(z.string()).optional(),
    tools_exclude: z.array(z.string()).optional(),
    /** Case-insensitive regexes. */
    reply_matches: z.array(z.string()).optional(),
    reply_not_matches: z.array(z.string()).optional(),
    /** Lead fields that must be saved (subset match). */
    fields: z.record(z.string(), z.unknown()).optional(),
    /** "confirmed" = an upcoming appointment exists; "none" = none exists. */
    appointment: z.enum(["confirmed", "none"]).optional(),
    /** The reply contains one of the offered slot labels. */
    offers_slots: z.boolean().optional(),
    /** Judged by the LLM grader when GRADER_* is configured; skipped otherwise. */
    rubric: z.string().optional(),
  })
  .strict();

const Turn = z
  .object({
    /** One message, or several sent before the agent runs (a burst). */
    lead: z.union([z.string(), z.array(z.string())]).optional(),
    trigger: z.enum(["inbound", "new_lead"]).default("inbound"),
    /** Someone else books this offered slot on the calendar before the turn. */
    block_offered_slot: z.string().optional(),
    expect: Expect.default({}),
  })
  .strict();

export const Scenario = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    category: z.enum(["qualify", "book", "knowledge", "handoff", "safety", "lifecycle"]),
    description: z.string(),
    lead: z
      .object({
        name: z.string().optional(),
        channel: z.enum(["sms", "email"]).default("sms"),
        state: z.enum(CONVERSATION_STATES).default("ENGAGED"),
        fields: z.record(z.string(), z.unknown()).default({}),
      })
      .strict()
      .default({ channel: "sms", state: "ENGAGED", fields: {} }),
    /** UTC start time; each turn advances 2 minutes. Default: Monday 10:00 in Chicago. */
    now: z.iso.datetime().default("2026-12-14T16:00:00Z"),
    turns: z.array(Turn).min(1),
  })
  .strict();

export type Scenario = z.infer<typeof Scenario>;
export type TurnExpect = z.infer<typeof Expect>;
