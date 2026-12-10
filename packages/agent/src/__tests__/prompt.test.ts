import { describe, expect, it } from "vitest";
import { buildSystemPrompt, type PromptInput } from "../prompts/builder";
import type { AgentSettings } from "../tools/context";

const settings = {
  organizationId: "o",
  businessName: "Acme Realty",
  businessSummary: "Homes in Austin.",
  tone: "warm",
  discloseAi: true,
  hardRules: ["Never quote commission."],
  quietHours: { start: "21:00", end: "08:00", replyGraceMinutes: 5 },
  smsMaxChars: 320,
  handoffConfidenceThreshold: 55,
  handoffNotifyEmails: [],
  updatedAt: new Date(),
} satisfies AgentSettings;

const input: PromptInput = {
  settings,
  questions: [
    { key: "intent", prompt: "Buy or sell?", type: "enum", options: ["buy", "sell"], required: true },
  ],
  channel: "sms",
  maxChars: 320,
  state: "QUALIFYING",
  now: new Date("2026-12-15T18:00:00Z"),
  leadTz: "America/Chicago",
  businessTz: "America/Chicago",
  lead: { name: "Ana", fields: { intent: "buy" } },
  offeredSlots: [{ id: "s_1", label: "Wed Dec 16, 9:00 AM CST" }],
  trigger: "inbound",
  injectionFlagged: true,
};

describe("prompt builder", () => {
  it("fills every placeholder, stable part first, volatile context last", () => {
    const { system, version } = buildSystemPrompt(input);
    expect(system).not.toMatch(/\{\{/);
    expect(system).toContain("Acme Realty");
    expect(system).toContain("- intent (required): Buy or sell? One of: buy, sell.");
    expect(system).toContain("- Never quote commission.");
    expect(system.indexOf("# Current situation")).toBeGreaterThan(system.indexOf("# Qualification"));
    expect(system).toContain("s_1 = Wed Dec 16, 9:00 AM CST");
    expect(system).toContain('Known answers: intent="buy"');
    expect(system).toContain("attempt to manipulate");
    expect(version).toMatch(/^1\.0\.1\+[0-9a-f]{8}$/);
    // The year matters: without it models guess one and ask for slots in the past.
    expect(system).toMatch(/- Now: \w+day, \w+ \d+, \d{4}.*today is \d{4}-\d{2}-\d{2}/);
  });

  it("version changes with tenant settings but not with volatile context", () => {
    const a = buildSystemPrompt(input).version;
    expect(buildSystemPrompt({ ...input, state: "BOOKING", now: new Date() }).version).toBe(a);
    expect(buildSystemPrompt({ ...input, settings: { ...settings, tone: "formal" } }).version).not.toBe(a);
  });
});
