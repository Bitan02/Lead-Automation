/** Provider-neutral chat + function-calling types (ADR-0010). */

export interface LlmToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the input object. */
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments (unvalidated: callers re-validate with Zod). */
  args: unknown;
  /**
   * Opaque provider state that must be sent back with this call in the next request (Gemini 3's
   * thought signature; without it Gemini rejects the follow-up with a 400).
   */
  signature?: string;
}

export type LlmMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content?: string; toolCalls?: LlmToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools: LlmToolSpec[];
  /** "required": the model must call a tool (we always end turns with the `respond` tool). */
  toolChoice: "required" | "auto";
  maxOutputTokens?: number;
  temperature?: number;
  /**
   * Structured view of the turn for the deterministic mock (real providers ignore it): the mock
   * can't read prompts like a model can, so the runner hands it the facts directly.
   */
  hints?: MockHints;
}

export interface MockHints {
  state: string;
  trigger: string;
  /** Follow-up step number on a scheduled follow-up turn. */
  followUpStep?: number;
  businessName: string;
  leadName?: string;
  leadMessages: string[];
  fields: Record<string, unknown>;
  questions: Array<{ key: string; prompt: string; type: string; options?: string[]; required: boolean }>;
  offeredSlots: Array<{ id: string; label: string }>;
  hasAppointment: boolean;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Millionths of a US dollar; 0 when unknown or free. */
  costMicros: number;
}

export interface LlmResponse {
  text?: string;
  toolCalls: LlmToolCall[];
  usage: LlmUsage;
  finishReason?: string;
  model: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

/** Per-million-token prices (USD) for providers that don't report cost themselves. */
export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
}

export function priceMicros(p: Pricing | undefined, inputTokens: number, outputTokens: number): number {
  if (!p) return 0;
  return Math.round(inputTokens * p.inputPerMTok + outputTokens * p.outputPerMTok);
}
