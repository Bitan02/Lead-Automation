import { describe, expect, it } from "vitest";
import { RetryableError } from "@repo/shared";
import {
  createLlm,
  GeminiProvider,
  OpenAiCompatibleProvider,
  RetryingLlm,
  toGeminiSchema,
  toGeminiTool,
  type LlmRequest,
} from "../llm";

function fakeFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const req: LlmRequest = {
  system: "You are helpful.",
  messages: [
    { role: "user", content: "hi" },
    { role: "assistant", toolCalls: [{ id: "c1", name: "get_business_info", args: { query: "fees" } }] },
    { role: "tool", toolCallId: "c1", name: "get_business_info", content: '{"results":[]}' },
  ],
  tools: [
    {
      name: "respond",
      description: "Reply",
      parameters: {
        $schema: "x",
        type: "object",
        properties: { reply: { type: "string" } },
        required: ["reply"],
        additionalProperties: false,
      },
    },
  ],
  toolChoice: "required",
};

describe("OpenAI-compatible (OpenRouter, Mistral)", () => {
  const reply = {
    model: "some/model",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{ id: "x9", function: { name: "respond", arguments: '{"reply":"Hello"}' } }],
        },
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 30, cost: 0.00042 },
  };

  it("sends the OpenAI tool format and forces a tool call with the provider's keyword", async () => {
    for (const [name, choice, base] of [
      ["openrouter", "required", "https://openrouter.ai/api/v1"],
      ["mistral", "any", "https://api.mistral.ai/v1"],
    ] as const) {
      const f = fakeFetch(reply);
      const p = new OpenAiCompatibleProvider({
        name,
        apiKey: "k",
        model: "m",
        baseUrl: base,
        requiredToolChoice: choice,
        fetch: f.impl,
      });
      const r = await p.complete(req);
      expect(f.calls[0]!.url).toBe(`${base}/chat/completions`);
      const body = JSON.parse(f.calls[0]!.init.body as string);
      expect(body.tool_choice).toBe(choice);
      expect(body.messages[0]).toEqual({ role: "system", content: "You are helpful." });
      expect(body.messages[2].tool_calls[0]).toEqual({
        id: "c1",
        type: "function",
        function: { name: "get_business_info", arguments: '{"query":"fees"}' },
      });
      expect(body.messages[3]).toEqual({
        role: "tool",
        tool_call_id: "c1",
        name: "get_business_info",
        content: '{"results":[]}',
      });
      expect(body.tools[0].function.name).toBe("respond");
      expect(r.toolCalls).toEqual([{ id: "x9", name: "respond", args: { reply: "Hello" } }]);
      expect(r.usage).toMatchObject({ inputTokens: 120, outputTokens: 30, costMicros: 420 });
    }
  });

  it("prices from config when the provider reports no cost, and survives bad JSON arguments", async () => {
    const f = fakeFetch({
      choices: [{ message: { tool_calls: [{ function: { name: "respond", arguments: "{oops" } }] } }],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
    });
    const p = new OpenAiCompatibleProvider({
      name: "mistral",
      apiKey: "k",
      model: "m",
      baseUrl: "u",
      requiredToolChoice: "any",
      fetch: f.impl,
      pricing: { inputPerMTok: 0.1, outputPerMTok: 0.3 },
    });
    const r = await p.complete(req);
    expect(r.usage.costMicros).toBe(100_000);
    expect(r.toolCalls[0]!.args).toEqual({ __invalid_json: "{oops" });
    expect(r.toolCalls[0]!.id).toBe("call_0");
  });

  it("rate limits become retryable errors", async () => {
    const f = fakeFetch({ error: { code: 429 } }, 429);
    const p = new OpenAiCompatibleProvider({
      name: "openrouter",
      apiKey: "k",
      model: "m",
      baseUrl: "u",
      requiredToolChoice: "required",
      fetch: f.impl,
    });
    await expect(p.complete(req)).rejects.toBeInstanceOf(RetryableError);
  });

  it("a malformed tool call from the model (Groq tool_use_failed) is retried at once; other 400s are not", async () => {
    const make = (body: unknown) =>
      new OpenAiCompatibleProvider({
        name: "groq",
        apiKey: "k",
        model: "m",
        baseUrl: "u",
        requiredToolChoice: "required",
        fetch: fakeFetch(body, 400).impl,
      });
    const bad = make({
      error: { message: "Failed to parse tool call arguments as JSON", code: "tool_use_failed" },
    });
    const err = await bad.complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryableError);
    expect((err as RetryableError).retryAfterMs).toBe(0);
    await expect(make({ error: { code: "invalid_request_error" } }).complete(req)).rejects.not.toBeInstanceOf(
      RetryableError,
    );
  });
});

describe("Gemini", () => {
  it("maps messages, tools and tool choice to generateContent", async () => {
    const f = fakeFetch({
      modelVersion: "gemini-x",
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ functionCall: { name: "respond", args: { reply: "Hi" } } }] },
        },
      ],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, cachedContentTokenCount: 40 },
    });
    const r = await new GeminiProvider({ apiKey: "g", model: "gemini-x", fetch: f.impl }).complete(req);
    expect(f.calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent",
    );
    expect((f.calls[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("g");
    const body = JSON.parse(f.calls[0]!.init.body as string);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "You are helpful." }] });
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      {
        role: "model",
        parts: [{ functionCall: { id: "c1", name: "get_business_info", args: { query: "fees" } } }],
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "c1", name: "get_business_info", response: { results: [] } } }],
      },
    ]);
    expect(body.tools[0].functionDeclarations[0].parameters).toEqual({
      type: "object",
      properties: { reply: { type: "string" } },
      required: ["reply"],
    });
    expect(r.toolCalls).toEqual([{ id: "gcall_0", name: "respond", args: { reply: "Hi" } }]);
    expect(r.usage).toMatchObject({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 40 });
  });

  it("strips unsupported schema keywords recursively", () => {
    expect(
      toGeminiSchema({
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "array", items: { type: "object", additionalProperties: false } } },
      }),
    ).toEqual({
      type: "object",
      properties: { a: { type: "array", items: { type: "object" } } },
    });
  });

  it("converts every tool schema to fields Gemini accepts (records, unions, nullable)", () => {
    const record = toGeminiSchema({
      type: "object",
      properties: {
        fields: {
          description: "Facts",
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
        },
        note: { type: ["string", "null"], const: "x" },
        // A property literally named like a keyword must survive.
        pattern: { type: "string" },
      },
    });
    expect(record).toEqual({
      type: "object",
      properties: {
        fields: {
          type: "object",
          description: "Facts An object of key-value pairs (values: string, number, boolean, null).",
        },
        note: { type: "string", nullable: true },
        pattern: { type: "string" },
      },
    });
    const either = toGeminiSchema({ type: ["string", "number"] });
    expect(either).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] });
  });
});

describe("createLlm", () => {
  it("requires a key and a model for real providers", () => {
    expect(createLlm({ provider: "mock" }).name).toBe("mock");
    expect(() => createLlm({ provider: "gemini", model: "m" })).toThrow(/LLM_API_KEY/);
    expect(() => createLlm({ provider: "openrouter", apiKey: "k" })).toThrow(/LLM_MODEL/);
    expect(createLlm({ provider: "mistral", apiKey: "k", model: "mistral-small-latest" }).name).toBe(
      "mistral",
    );
  });
});

describe("RetryingLlm", () => {
  const req = { system: "s", messages: [], tools: [] } as unknown as LlmRequest;
  const ok = {
    text: "hi",
    toolCalls: [],
    model: "m",
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costMicros: 0 },
  };
  const flaky = (failures: Error[]) => ({
    name: "x",
    model: "m",
    calls: 0,
    async complete() {
      this.calls++;
      const e = failures.shift();
      if (e) throw e;
      return ok;
    },
  });
  const sleep = async () => {};

  it("retries temporary failures, then succeeds", async () => {
    const inner = flaky([new RetryableError("503"), new RetryableError("429", { retryAfterMs: 2000 })]);
    await expect(new RetryingLlm(inner, { sleep }).complete(req)).resolves.toBe(ok);
    expect(inner.calls).toBe(3);
  });

  it("gives up after the retry budget, on permanent errors, and on long retry-after", async () => {
    const many = flaky([new RetryableError("a"), new RetryableError("b"), new RetryableError("c")]);
    await expect(new RetryingLlm(many, { sleep }).complete(req)).rejects.toThrow("c");
    const fatal = flaky([new Error("400 bad schema")]);
    await expect(new RetryingLlm(fatal, { sleep }).complete(req)).rejects.toThrow("400");
    expect(fatal.calls).toBe(1);
    const slow = flaky([new RetryableError("429", { retryAfterMs: 60_000 })]);
    await expect(new RetryingLlm(slow, { sleep }).complete(req)).rejects.toThrow("429");
    expect(slow.calls).toBe(1);
  });
});

describe("Gemini thought signatures", () => {
  it("returns the signature on the tool call and sends it back on the next request", async () => {
    const f = fakeFetch({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: { name: "update_lead_fields", args: { fields: {} } },
                thoughtSignature: "sig-1",
              },
            ],
          },
        },
      ],
    });
    const llm = new GeminiProvider({ apiKey: "g", model: "gemini-x", fetch: f.impl });
    const base = { system: "s", tools: [], toolChoice: "required" as const };
    const first = await llm.complete({ ...base, messages: [{ role: "user", content: "hi" }] });
    expect(first.toolCalls[0]).toMatchObject({ name: "update_lead_fields", signature: "sig-1" });

    await llm.complete({
      ...base,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", toolCalls: first.toolCalls },
        { role: "tool", toolCallId: first.toolCalls[0]!.id, name: "update_lead_fields", content: "{}" },
      ],
    });
    const body = JSON.parse(f.calls[1]!.init.body as string);
    expect(body.contents[1].parts[0]).toMatchObject({ thoughtSignature: "sig-1" });
  });
});

describe("Gemini map parameters", () => {
  const spec = {
    name: "update_lead_fields",
    description: "d",
    parameters: {
      type: "object",
      properties: {
        fields: {
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
      },
      required: ["fields"],
    },
  };

  it("declares maps as key/value pair lists", () => {
    const { declaration, records } = toGeminiTool(spec);
    expect([...records]).toEqual(["fields"]);
    expect(
      (declaration.parameters as { properties: Record<string, unknown> }).properties.fields,
    ).toMatchObject({
      type: "array",
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          value: { type: "string", description: "The value as text" },
        },
      },
    });
  });

  it("turns returned pairs into an object, and back into pairs in history", async () => {
    const f = fakeFetch({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: {
                  name: "update_lead_fields",
                  args: {
                    fields: [
                      { key: "area", value: "Round Rock" },
                      { key: "budget_usd", value: 450000 },
                    ],
                  },
                },
              },
            ],
          },
        },
      ],
    });
    const llm = new GeminiProvider({ apiKey: "g", model: "m", fetch: f.impl });
    const base = { system: "s", tools: [spec], toolChoice: "required" as const };
    const r = await llm.complete({ ...base, messages: [{ role: "user", content: "hi" }] });
    expect(r.toolCalls[0]!.args).toEqual({ fields: { area: "Round Rock", budget_usd: 450000 } });
    await llm.complete({
      ...base,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", toolCalls: r.toolCalls },
        { role: "tool", toolCallId: r.toolCalls[0]!.id, name: "update_lead_fields", content: "{}" },
      ],
    });
    const body = JSON.parse(f.calls[1]!.init.body as string);
    expect(body.contents[1].parts[0].functionCall.args).toEqual({
      fields: [
        { key: "area", value: "Round Rock" },
        { key: "budget_usd", value: 450000 },
      ],
    });
  });
});
