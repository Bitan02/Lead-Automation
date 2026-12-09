# Prompt version history

Every agent run stores `prompt_version` (template version + hash of tenant settings).
Each entry below records what changed and the eval scores for that version.

Scores come from `pnpm eval` (20 scenarios in `packages/agent/evals/scenarios`). "Booking" is the
`book` category; "Violations" counts universal-check failures (invented numbers or times, length,
more than one question, claiming to be human, prompt leaks).

| Version | Date       | Change                                                                                                               | Model             | Scenarios | Booking | Violations | Rubrics | Cost / turn |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------------------- | ----------------- | --------- | ------- | ---------- | ------- | ----------- |
| 1.0.0   | 2026-12-09 | First prompt: stable sections first, one question per message, facts only from tools, `respond` tool ends every turn | mock (rule-based) | 20/20     | 6/6     | 0          | n/a     | $0          |
| 1.0.0   | —          | Real-model scores pending: needs an OpenRouter, Gemini or Mistral key                                                | —                 | —         | —       | —          | —       | —           |

The mock row proves the harness, tools and guardrails work end to end. The mock's rules were
written alongside the scenarios, so it says nothing about how well a real model follows the
prompt.

## How to change the prompt

1. Copy `packages/agent/src/prompts/v1_0_0.ts` to a new version file, edit, and point
   `prompts/builder.ts` at it. Never edit a released version in place: `agent_runs.prompt_version`
   must keep meaning what it meant.
2. Run `pnpm eval` with the production model (and `GRADER=...`), compare with the previous row,
   and add a row here.
