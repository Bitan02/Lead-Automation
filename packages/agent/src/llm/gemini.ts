import { request, type Fetch } from "@repo/integrations";
import {
  priceMicros,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolSpec,
  type Pricing,
} from "./types";

export interface GeminiConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  pricing?: Pricing;
  fetch?: Fetch;
  timeoutMs?: number;
  /**
   * Gemini 3 models think before answering by default (hundreds of hidden tokens, seconds of
   * latency, counted against maxOutputTokens). "low" skips most of it; "default" sends nothing.
   */
  thinkingLevel?: "low" | "high" | "default";
}

interface GeminiPart {
  text?: string;
  thoughtSignature?: string;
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
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (!GEMINI_SCHEMA_KEYS.has(k)) continue; // propertyNames, additionalProperties, $schema, const...
    if (k === "properties" && v && typeof v === "object")
      out[k] = Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, toGeminiSchema(sub)]));
    else if (k === "items") out[k] = toGeminiSchema(v);
    else if (k === "anyOf" && Array.isArray(v)) out[k] = v.map(toGeminiSchema);
    else out[k] = v;
  }
  // JSON Schema unions ("type": ["string", "null"]) become nullable / anyOf.
  if (Array.isArray(s.type)) {
    const types = (s.type as string[]).filter((t) => t !== "null");
    if (types.length < s.type.length) out.nullable = true;
    if (types.length === 1) out.type = types[0];
    else {
      delete out.type;
      out.anyOf = types.map((t) => ({ type: t }));
    }
  }
  // A free-form map (record): Gemini can't express its value type, so say it in words.
  const extra = s.additionalProperties;
  if (s.type === "object" && !s.properties && extra && typeof extra === "object") {
    const t = (extra as { type?: unknown }).type;
    const kinds = (Array.isArray(t) ? t : [t]).filter(Boolean).join(", ");
    out.description = [s.description, `An object of key-value pairs${kinds ? ` (values: ${kinds})` : ""}.`]
      .filter(Boolean)
      .join(" ");
  }
  return out;
}

/** The OpenAPI subset Gemini accepts in function parameters (https://ai.google.dev/api/caching#Schema). */
const GEMINI_SCHEMA_KEYS = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "maxItems",
  "minItems",
  "properties",
  "required",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "anyOf",
  "propertyOrdering",
  "items",
  "minimum",
  "maximum",
]);

/** Top-level parameters that are free-form maps (`z.record`), per tool name. */
type RecordParams = Map<string, Set<string>>;

const isRecordSchema = (
  s: unknown,
): s is { additionalProperties: { type?: unknown }; description?: string } => {
  const o = s as Record<string, unknown> | null;
  return Boolean(
    o &&
    o.type === "object" &&
    !o.properties &&
    o.additionalProperties &&
    typeof o.additionalProperties === "object",
  );
};

/**
 * Gemini can't fill an object whose keys aren't declared (it sends `{}`), so top-level map
 * parameters are declared as a list of {key, value} pairs and converted back on the way in.
 */
export function toGeminiTool(t: LlmToolSpec): { declaration: Record<string, unknown>; records: Set<string> } {
  const records = new Set<string>();
  const props = (t.parameters.properties ?? {}) as Record<string, unknown>;
  const rewritten: Record<string, unknown> = {};
  for (const [name, sub] of Object.entries(props)) {
    if (!isRecordSchema(sub)) {
      rewritten[name] = sub;
      continue;
    }
    records.add(name);
    // Values are declared as text: a union type made the smaller models garble items. The tools
    // convert text to the question's type (numbers like "450k", yes/no, options).
    const vt = sub.additionalProperties.type;
    const nullable = Array.isArray(vt) && vt.includes("null");
    rewritten[name] = {
      type: "array",
      description: [sub.description, "One item per key."].filter(Boolean).join(" "),
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          value: {
            type: "string",
            description: "The value as text",
            ...(nullable ? { nullable: true } : {}),
          },
        },
        required: ["key", "value"],
      },
    };
  }
  return {
    declaration: {
      name: t.name,
      description: t.description,
      parameters: toGeminiSchema({ ...t.parameters, properties: rewritten }),
    },
    records,
  };
}

/** Converts map parameters between our object form and Gemini's pair-list form. */
function mapRecordArgs(
  args: unknown,
  records: Set<string> | undefined,
  to: "pairs" | "object",
): Record<string, unknown> {
  const a = { ...((args ?? {}) as Record<string, unknown>) };
  for (const name of records ?? []) {
    const v = a[name];
    if (to === "pairs" && v && typeof v === "object" && !Array.isArray(v))
      a[name] = Object.entries(v).map(([key, value]) => ({ key, value }));
    if (to === "object" && Array.isArray(v))
      a[name] = Object.fromEntries(
        v
          .filter(
            (e): e is { key: string; value: unknown } =>
              Boolean(e) && typeof (e as { key?: unknown }).key === "string",
          )
          .map((e) => [e.key, e.value]),
      );
  }
  return a;
}

function toContents(messages: LlmMessage[], records: RecordParams) {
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
          functionCall: { id: c.id, name: c.name, args: mapRecordArgs(c.args, records.get(c.name), "pairs") },
          ...(c.signature ? { thoughtSignature: c.signature } : {}),
        });
    }
  }
  return contents;
}

/**
 * Gemini `generateContent` with function calling (no SDK).
 * https://ai.google.dev/api/generate-content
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
    const tools = req.tools.map(toGeminiTool);
    const records: RecordParams = new Map(req.tools.map((t, i) => [t.name, tools[i]!.records]));
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toContents(req.messages, records),
      tools: [{ functionDeclarations: tools.map((t) => t.declaration) }],
      toolConfig: { functionCallingConfig: { mode: req.toolChoice === "required" ? "ANY" : "AUTO" } },
      generationConfig: {
        temperature: req.temperature ?? 0.3,
        maxOutputTokens: req.maxOutputTokens ?? 800,
        ...(this.cfg.thinkingLevel && this.cfg.thinkingLevel !== "default"
          ? { thinkingConfig: { thinkingLevel: this.cfg.thinkingLevel } }
          : {}),
      },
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
        args: mapRecordArgs(p.functionCall!.args, records.get(p.functionCall!.name), "object"),
        ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}),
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
