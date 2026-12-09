import { RetryableError } from "@repo/shared";
import { describe, expect, it } from "vitest";
import { createLlm, GeminiProvider, OpenAiCompatibleProvider, toGeminiSchema, type LlmRequest } from "../llm";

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
