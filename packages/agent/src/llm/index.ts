import { GeminiProvider } from "./gemini";
import { MockLlm } from "./mock";
import { OpenAiCompatibleProvider } from "./openai-compatible";
import { RetryingLlm } from "./retry";
import type { LlmProvider, Pricing } from "./types";

export * from "./types";
export * from "./mock";
export * from "./openai-compatible";
export * from "./gemini";
export * from "./retry";

export interface LlmConfig {
  provider: "mock" | "openrouter" | "gemini" | "mistral" | "groq";
  model?: string;
  apiKey?: string;
  pricing?: Pricing;
  /** Shown to OpenRouter as the app name (optional attribution). */
  appName?: string;
  /** Gemini only: thinking level (default "low", for reply latency). */
  thinkingLevel?: "low" | "high" | "default";
  /** Called when a temporary provider error is retried inside the call. */
  onRetry?: (info: { attempt: number; waitMs: number; error: string }) => void;
  /** Mock provider only: simulated response time in ms (load tests). */
  mockLatencyMs?: number;
}

/** Builds the configured provider; real providers need a key and an explicit model name. */
export function createLlm(cfg: LlmConfig): LlmProvider {
  if (cfg.provider === "mock") return new MockLlm({ latencyMs: cfg.mockLatencyMs });
  return new RetryingLlm(createRealLlm({ ...cfg, provider: cfg.provider }), { onRetry: cfg.onRetry });
}

function createRealLlm(cfg: LlmConfig & { provider: Exclude<LlmConfig["provider"], "mock"> }): LlmProvider {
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
    case "groq":
      // OpenAI-compatible; Groq doesn't report cost, so set LLM_PRICE_* for cost tracking.
      return new OpenAiCompatibleProvider({
        name: "groq",
        apiKey: cfg.apiKey,
        model: cfg.model,
        baseUrl: "https://api.groq.com/openai/v1",
        requiredToolChoice: "required",
        pricing: cfg.pricing,
      });
    case "gemini":
      return new GeminiProvider({
        apiKey: cfg.apiKey,
        model: cfg.model,
        pricing: cfg.pricing,
        thinkingLevel: cfg.thinkingLevel ?? "low",
      });
  }
}
