import { CONVERSATION_STATES } from "@repo/shared";
import { z } from "zod";

/** Input of the terminal `respond` tool: the structured result of every turn. */
export const RespondInput = z.object({
  reply: z.string().min(1).max(2000).describe("The message to send to the lead"),
  confidence: z.number().min(0).max(1).describe("0-1: how sure you are the reply is right and appropriate"),
  extracted_fields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional()
    .describe("Facts the lead stated"),
  next_state_suggestion: z
    .enum(CONVERSATION_STATES)
    .nullable()
    .optional()
    .describe('"NURTURE" if the lead says not now; otherwise null'),
  handoff_reason: z
    .enum(["requested_human", "anger", "legal", "medical", "low_confidence", "unanswerable"])
    .nullable()
    .optional(),
  injection_suspected: z.boolean().optional(),
});
export type RespondInput = z.infer<typeof RespondInput>;

export const RESPOND_DESCRIPTION =
  "Finish the turn: the reply to send plus your assessment. Call exactly once, last.";
