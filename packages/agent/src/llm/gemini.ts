import { request, type Fetch } from "@repo/integrations";
import {
  priceMicros,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type Pricing,
} from "./types";

export interface GeminiConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  pricing?: Pricing;
  fetch?: Fetch;
  timeoutMs?: number;
}

interface GeminiPart {
  text?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface GeminiResponse {
  modelVersion?: string;
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

/** Gemini's function declarations accept an OpenAPI subset: drop JSON Schema keywords it rejects. */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema" || k === "additionalProperties" || k === "$id" || k === "default") continue;
    out[k] = toGeminiSchema(v);
  }
  return out;
}

function toContents(messages: LlmMessage[]) {
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  const push = (role: "user" | "model", part: GeminiPart) => {
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(part);
    else contents.push({ role, parts: [part] });
  };
  for (const m of messages) {
    if (m.role === "user") push("user", { text: m.content });
    else if (m.role === "tool") {
      let response: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(m.content);
        response =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { result: parsed };
      } catch {
        response = { result: m.content };
      }
      push("user", { functionResponse: { id: m.toolCallId, name: m.name, response } });
    } else {
      if (m.content) push("model", { text: m.content });
      for (const c of m.toolCalls ?? [])
        push("model", {
          functionCall: { id: c.id, name: c.name, args: (c.args ?? {}) as Record<string, unknown> },
        });
    }
  }
  return contents;
}

/**
 * Gemini `generateContent` with function calling (no SDK).
 * https://ai.google.dev/api/generate-content
 * Not yet exercised against a live key: see docs/PROMPTS.md.
 */
export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly fetch: Fetch;

  constructor(private readonly cfg: GeminiConfig) {
    this.model = cfg.model;
    this.fetch = cfg.fetch ?? fetch;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const base = this.cfg.baseUrl ?? "https://generativelanguage.googleapis.com";
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toContents(req.messages),
      tools: [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: toGeminiSchema(t.parameters),
          })),
        },
      ],
      toolConfig: { functionCallingConfig: { mode: req.toolChoice === "required" ? "ANY" : "AUTO" } },
      generationConfig: { temperature: req.temperature ?? 0.3, maxOutputTokens: req.maxOutputTokens ?? 800 },
    };
    const res = await request(
      this.fetch,
      `${base}/v1beta/models/${encodeURIComponent(this.cfg.model)}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": this.cfg.apiKey, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      { provider: "gemini", idempotent: true, timeoutMs: this.cfg.timeoutMs ?? 45_000 },
    );
    const json = (await res.json()) as GeminiResponse;
    const cand = json.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    let seq = 0;
    const toolCalls = parts
      .filter((p) => p.functionCall)
      .map((p) => ({
        id: p.functionCall!.id ?? `gcall_${seq++}`,
        name: p.functionCall!.name,
        args: p.functionCall!.args ?? {},
      }));
    const text = parts.map((p) => p.text ?? "").join("") || undefined;
    const u = json.usageMetadata ?? {};
    const inputTokens = u.promptTokenCount ?? 0;
    const outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
    return {
      text,
      toolCalls,
      finishReason: cand?.finishReason,
      model: json.modelVersion ?? this.cfg.model,
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: u.cachedContentTokenCount ?? 0,
        costMicros: priceMicros(this.cfg.pricing, inputTokens, outputTokens),
      },
    };
  }
}
