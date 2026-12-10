import { FatalError, RetryableError, request, type Fetch } from "@repo/integrations";
import {
  priceMicros,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type Pricing,
} from "./types";

export interface OpenAiCompatibleConfig {
  name: "openrouter" | "mistral" | "groq";
  apiKey: string;
  model: string;
  baseUrl: string;
  /** How this provider spells "must call a tool": OpenRouter `required`, Mistral `any`. */
  requiredToolChoice: "required" | "any";
  extraHeaders?: Record<string, string>;
  pricing?: Pricing;
  fetch?: Fetch;
  timeoutMs?: number;
}

interface ChatResponse {
  model?: string;
  choices: Array<{
    finish_reason?: string;
    message: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function: { name: string; arguments: string | Record<string, unknown> };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function toWire(m: LlmMessage) {
  if (m.role === "user") return { role: "user", content: m.content };
  if (m.role === "tool")
    return { role: "tool", tool_call_id: m.toolCallId, name: m.name, content: m.content };
  return {
    role: "assistant",
    content: m.content ?? "",
    ...(m.toolCalls?.length
      ? {
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        }
      : {}),
  };
}

/**
 * OpenAI-style chat completions with function calling. Serves OpenRouter
 * (https://openrouter.ai/api/v1) and Mistral (https://api.mistral.ai/v1), which differ only in the
 * value that forces a tool call.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;
  readonly model: string;
  private readonly fetch: Fetch;

  constructor(private readonly cfg: OpenAiCompatibleConfig) {
    this.name = cfg.name;
    this.model = cfg.model;
    this.fetch = cfg.fetch ?? fetch;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const body = {
      model: this.cfg.model,
      messages: [{ role: "system", content: req.system }, ...req.messages.map(toWire)],
      tools: req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      tool_choice: req.toolChoice === "required" ? this.cfg.requiredToolChoice : "auto",
      parallel_tool_calls: false,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxOutputTokens ?? 800,
    };
    const res = await request(
      this.fetch,
      `${this.cfg.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cfg.apiKey}`,
          "content-type": "application/json",
          ...this.cfg.extraHeaders,
        },
        body: JSON.stringify(body),
      },
      // Nothing is sent to a lead by this call, so any failure is safe to retry.
      { provider: this.cfg.name, idempotent: true, timeoutMs: this.cfg.timeoutMs ?? 45_000 },
    ).catch((err: unknown) => {
      // Groq returns 400 `tool_use_failed` when the model itself writes a malformed tool call.
      // That's a bad sample, not a bad request: asking again usually gets a valid one.
      if (err instanceof FatalError && err.message.includes("tool_use_failed"))
        throw new RetryableError(err.message, { cause: err, retryAfterMs: 0 });
      throw err;
    });
    const json = (await res.json()) as ChatResponse;
    const choice = json.choices?.[0];
    let seq = 0;
    const toolCalls = (choice?.message.tool_calls ?? []).map((c) => ({
      id: c.id || `call_${seq++}`,
      name: c.function.name,
      args: parseArgs(c.function.arguments),
    }));
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    return {
      text: choice?.message.content ?? undefined,
      toolCalls,
      finishReason: choice?.finish_reason,
      model: json.model ?? this.cfg.model,
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        costMicros:
          typeof json.usage?.cost === "number"
            ? Math.round(json.usage.cost * 1_000_000)
            : priceMicros(this.cfg.pricing, inputTokens, outputTokens),
      },
    };
  }
}

/** Arguments arrive as a JSON string (sometimes already an object); bad JSON becomes {__invalid}. */
export function parseArgs(a: string | Record<string, unknown> | undefined): unknown {
  if (a === undefined || a === "") return {};
  if (typeof a !== "string") return a;
  try {
    return JSON.parse(a);
  } catch {
    return { __invalid_json: a };
  }
}
