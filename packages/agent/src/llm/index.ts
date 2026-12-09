import { GeminiProvider } from "./gemini";
import { MockLlm } from "./mock";
import { OpenAiCompatibleProvider } from "./openai-compatible";
import type { LlmProvider, Pricing } from "./types";

export * from "./types";
export * from "./mock";
export * from "./openai-compatible";
export * from "./gemini";

export interface LlmConfig {
  provider: "mock" | "openrouter" | "gemini" | "mistral";
  model?: string;
  apiKey?: string;
  pricing?: Pricing;
  /** Shown to OpenRouter as the app name (optional attribution). */
  appName?: string;
  /** Mock provider only: simulated response time in ms (load tests). */
  mockLatencyMs?: number;
}

/** Builds the configured provider; real providers need a key and an explicit model name. */
export function createLlm(cfg: LlmConfig): LlmProvider {
  if (cfg.provider === "mock") return new MockLlm({ latencyMs: cfg.mockLatencyMs });
  if (!cfg.apiKey) throw new Error(`LLM_PROVIDER=${cfg.provider} needs LLM_API_KEY`);
  if (!cfg.model)
    throw new Error(
      `LLM_PROVIDER=${cfg.provider} needs LLM_MODEL (e.g. a model id from the provider's catalog)`,
    );
  switch (cfg.provider) {
    case "openrouter":
      return new OpenAiCompatibleProvider({
        name: "openrouter",
        apiKey: cfg.apiKey,
        model: cfg.model,
        baseUrl: "https://openrouter.ai/api/v1",
        requiredToolChoice: "required",
        extraHeaders: cfg.appName ? { "X-Title": cfg.appName } : undefined,
        pricing: cfg.pricing,
      });
    case "mistral":
      return new OpenAiCompatibleProvider({
        name: "mistral",
        apiKey: cfg.apiKey,
        model: cfg.model,
        baseUrl: "https://api.mistral.ai/v1",
        requiredToolChoice: "any",
        pricing: cfg.pricing,
      });
    case "gemini":
      return new GeminiProvider({ apiKey: cfg.apiKey, model: cfg.model, pricing: cfg.pricing });
  }
}
