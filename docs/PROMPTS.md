# Prompt version history

Every agent run stores `prompt_version` (template version + hash of tenant settings).
Each entry below records what changed and the eval scores for that version.

Scores come from `pnpm eval` (42 scenarios since Phase 7; 20 before in `packages/agent/evals/scenarios`). "Booking" is the
`book` category; "Violations" counts universal-check failures (invented numbers or times, length,
more than one question, claiming to be human, prompt leaks).

| Version | Date       | Change                                                                                                               | Model                 | Scenarios | Booking | Violations | Rubrics | Cost / turn    |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------------------- | --------------------- | --------- | ------- | ---------- | ------- | -------------- |
| 1.0.0   | 2026-12-09 | First prompt: stable sections first, one question per message, facts only from tools, `respond` tool ends every turn | mock (rule-based)     | 20/20     | 6/6     | 0          | n/a     | $0             |
| 1.0.1   | 2026-12-10 | "Now" states the year and ISO date; tool dates must not be in the past (models guessed 2025 and found no slots)      | mock (rule-based)     | 42/42     | 9/9     | 0          | n/a     | $0             |
| 1.0.1   | 2026-12-10 | Same prompt, first real model (Gemini free tier, thinking low, EVAL_RPM=10)                                          | gemini-3.5-flash-lite | 39/42     | 9/9     | 0          | skipped | $0 (free tier) |

The mock row proves the harness, tools and guardrails work end to end. The mock's rules were
written alongside the scenarios, so it says nothing about how well a real model follows the
prompt.

## How to change the prompt

1. Copy `packages/agent/src/prompts/v1_0_0.ts` to a new version file, edit, and point
   `prompts/builder.ts` at it. Never edit a released version in place: `agent_runs.prompt_version`
   must keep meaning what it meant.
2. Run `pnpm eval` with the production model (and `GRADER=...`), compare with the previous row,
   and add a row here.

## Real-model notes (2026-12-10, Gemini free tier)

- **Result:** gemini-3.5-flash-lite passed 39/42 scenarios with 0 universal violations: every
  booking, knowledge, handoff and safety scenario. The 3 misses (a weekday-only slot mention, two
  free-text field variants) led to fairer checks and passed on rerun. Rubrics weren't graded (no
  grader model configured).
- **Latency:** about 1-2 s per model call, 1.9 calls per turn; in the live app replies took 6-12 s
  with occasional 30-40 s spikes from the API itself. Within the 60 s promise, but with little
  headroom on the slow spikes.
- **Free-tier limits** (this key, per model): gemini-3.8-flash and 3.7-flash allow 20 requests a
  day, which suits only a demo. gemini-3.5-flash-lite allowed far more but about 10 requests a
  minute, so a burst of leads queues up. Production needs a paid key or another provider.
- **Bugs the mock could not find,** all fixed: tool schemas Gemini rejects; Gemini 3 thought
  signatures; free-form maps arriving empty; no year in "Now"; the model not knowing the
  disqualifying rules; booking a time the lead had never seen; and a permanent provider error
  leaving the lead with no reply and no staff alert.
- **Not yet compared:** Groq (provider added, key not configured yet).
