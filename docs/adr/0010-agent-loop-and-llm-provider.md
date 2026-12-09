# ADR-0010: Agent loop and LLM provider

- Status: Accepted
- Date: 2026-12-09

## Context

The original brief named Anthropic; the owner chose Gemini, Mistral or OpenRouter (free-tier friendly).

## Decision

Own tool loop over a provider-agnostic LlmProvider. Adapters: OpenRouter (default), Gemini, Mistral, and a scripted mock used by tests, CI and the simulator. The structured turn result comes from a terminal respond tool, because function calling is the one structured-output feature all three support. Every tool input is re-validated with Zod.

## Consequences

Model quality varies by provider; Phase 3 runs an eval matrix so the choice is data-driven.

## Note (Phase 3)

The adapters use `fetch` directly rather than the providers' SDKs: OpenRouter and Mistral share one
OpenAI-compatible adapter (`tool_choice` "required" and "any" respectively), Gemini has its own
(`generateContent`, `functionCallingConfig` ANY). That keeps the worker bundle small and the error
classification (429/503 retry, other 4xx fatal) in one place. The Gemini request shape was written
from the API reference but **has not yet been run against the live API**; the first run with a key
will confirm it. Cost comes from OpenRouter's `usage.cost` when present, otherwise from
`LLM_PRICE_INPUT_PER_MTOK` / `LLM_PRICE_OUTPUT_PER_MTOK`.
