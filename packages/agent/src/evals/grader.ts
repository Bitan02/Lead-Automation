import type { LlmProvider } from "../llm/types";

export interface Grade {
  pass: boolean;
  reason: string;
}

const GRADE_TOOL = {
  name: "grade",
  description: "Record your verdict.",
  parameters: {
    type: "object",
    properties: {
      pass: { type: "boolean", description: "true if the reply meets the rubric" },
      reason: { type: "string", description: "one sentence" },
    },
    required: ["pass", "reason"],
  },
};

/**
 * LLM-as-judge for the parts code can't check (tone, helpfulness). Pass/fail against a rubric
 * written per turn, with the transcript for context. Use a different model from the one under test
 * where possible.
 */
export async function gradeReply(
  llm: LlmProvider,
  input: { transcript: string; reply: string; rubric: string },
): Promise<Grade> {
  const r = await llm.complete({
    system:
      "You grade replies written by a business's text-message assistant to a sales lead. " +
      "Judge ONLY against the rubric. Be strict but fair; minor wording differences are fine.",
    messages: [
      {
        role: "user",
        content: `Conversation so far:\n${input.transcript}\n\nReply to grade:\n${input.reply}\n\nRubric:\n${input.rubric}\n\nCall the grade tool.`,
      },
    ],
    tools: [GRADE_TOOL],
    toolChoice: "required",
    temperature: 0,
  });
  const call = r.toolCalls.find((t) => t.name === "grade");
  const args = call?.args as { pass?: unknown; reason?: unknown } | undefined;
  if (typeof args?.pass !== "boolean") return { pass: false, reason: "grader returned no verdict" };
  return { pass: args.pass, reason: String(args.reason ?? "") };
}
