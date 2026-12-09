# ADR-0010: Agent loop and LLM provider

- Status: Accepted
- Date: 2026-12-09

## Context

The original brief named Anthropic; the owner chose Gemini, Mistral or OpenRouter (free-tier friendly).

## Decision

Own tool loop over a provider-agnostic LlmProvider. Adapters: OpenRouter (default), Gemini, Mistral, and a scripted mock used by tests, CI and the simulator. The structured turn result comes from a terminal respond tool, because function calling is the one structured-output feature all three support. Every tool input is re-validated with Zod.

## Consequences

Model quality varies by provider; Phase 3 runs an eval matrix so the choice is data-driven.
