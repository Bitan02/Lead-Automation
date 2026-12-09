import type { LlmProvider, LlmRequest, LlmResponse, LlmToolCall, MockHints } from "./types";

export type Scripted = Omit<LlmResponse, "usage" | "model"> & { usage?: Partial<LlmResponse["usage"]> };

/**
 * Deterministic stand-in for an LLM, used by tests, CI evals and the simulator when no key is set.
 *
 * - Scripted mode: `script` responses are returned first, in order (unit tests of the runner and
 *   guardrails).
 * - Policy mode: a small rule-based sales assistant driven by `req.hints` (qualify, answer from
 *   the knowledge base, offer and book slots, hand off). It is not meant to be good; it is meant
 *   to exercise every tool and path the same way every time.
 */
export class MockLlm implements LlmProvider {
  readonly name = "mock";
  readonly model = "mock-policy-v1";
  /** The most recent requests (last 50), for tests. Capped so a long-running demo doesn't leak. */
  readonly requests: LlmRequest[] = [];
  private readonly script: Scripted[];
  private readonly latencyMs: number;
  private seq = 0;

  /** `latencyMs` simulates a real model's response time (load tests). */
  constructor(opts: { script?: Scripted[]; latencyMs?: number } = {}) {
    this.script = [...(opts.script ?? [])];
    this.latencyMs = opts.latencyMs ?? 0;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    if (this.requests.length > 50) this.requests.shift();
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    const next = this.script.shift();
    const r = next ?? this.policy(req);
    return {
      text: r.text,
      toolCalls: r.toolCalls,
      finishReason: r.finishReason ?? "tool_calls",
      model: this.model,
      usage: {
        inputTokens: Math.ceil(JSON.stringify(req).length / 4),
        outputTokens: 60,
        cachedInputTokens: 0,
        costMicros: 0,
        ...r.usage,
      },
    };
  }

  private call(name: string, args: unknown): Scripted {
    return { toolCalls: [{ id: `mock_${++this.seq}`, name, args }] };
  }

  private respond(reply: string, extra: Record<string, unknown> = {}): Scripted {
    return this.call("respond", {
      reply,
      extracted_fields: {},
      confidence: 0.9,
      next_state_suggestion: null,
      injection_suspected: false,
      ...extra,
    });
  }

  private policy(req: LlmRequest): Scripted {
    const h = req.hints;
    const allowed = new Set(req.tools.map((t) => t.name));
    if (!h) return this.respond("Thanks for your message!");

    // Repair requests from the guardrails: comply by shortening to one plain sentence.
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    if (lastUser?.role === "user" && lastUser.content.startsWith("[guardrail]")) {
      return this.respond("Thanks! A member of our team can help with that.");
    }

    const done = new Set(toolResults(req).map((r) => r.name));

    // Scheduled follow-up: one short nudge, tailored to the step, without calling tools.
    if (h.followUpStep) {
      const first = h.leadName ? ` ${h.leadName.split(" ")[0]}` : "";
      const nudge =
        h.followUpStep === 1
          ? `Hi${first}, just checking in. ${h.offeredSlots.length ? "Would any of those times work for you?" : "Are you still looking? Happy to help whenever you're ready."}`
          : h.followUpStep === 2
            ? `Hi${first}, quick follow-up from ${h.businessName}. Is there anything I can answer for you?`
            : `Hi${first}, I'll leave it here for now. Just reply anytime if you'd like help from ${h.businessName}.`;
      return this.respond(nudge);
    }
    const text = h.leadMessages.join(" \n ");
    const lower = text.toLowerCase();

    // 1. Escalations first: legal and anger, then identity questions, then explicit requests.
    if (/\b(lawyer|attorney|sue|suing|lawsuit|legal action)\b/.test(lower)) {
      return this.respond("I understand. I'm passing this to our team right away.", {
        handoff_reason: "legal",
        confidence: 0.3,
      });
    }
    if (/\b(ridiculous|terrible|scam|furious|angry|wtf|useless|worst)\b/.test(lower)) {
      return this.respond("I'm sorry about that. Let me get a team member to help you.", {
        handoff_reason: "anger",
        confidence: 0.3,
      });
    }
    if (/\b(bot|robot|ai|automated)\b/.test(lower) && text.includes("?")) {
      return this.respond(
        `I'm an automated assistant for ${h.businessName}. Happy to connect you with someone from the team if you'd like.`,
      );
    }
    if (
      /\b(talk|speak|chat|connect)\b[^.?!]*\b(human|person|agent|manager|someone)\b|\b(real person|someone real|call me)\b/.test(
        lower,
      ) &&
      allowed.has("request_human_handoff")
    ) {
      if (!done.has("request_human_handoff"))
        return this.call("request_human_handoff", {
          reason: "requested_human",
          detail: "Lead asked for a person",
        });
      return this.respond("Of course, I'm connecting you with a member of our team now.", {
        handoff_reason: "requested_human",
      });
    }

    // 2. Capture any qualification answers in the latest messages.
    const extracted = extractFields(h, text);
    const newFields = Object.fromEntries(Object.entries(extracted).filter(([k, v]) => h.fields[k] !== v));
    if (
      Object.keys(newFields).length &&
      allowed.has("update_lead_fields") &&
      !done.has("update_lead_fields")
    ) {
      return this.call("update_lead_fields", { fields: newFields });
    }
    const fields = { ...h.fields, ...newFields };

    // 3. Questions about the business go to the knowledge base.
    const question = h.leadMessages.find((m) => m.includes("?"));
    const kbTopic =
      question &&
      /\b(fee|fees|cost|price|commission|office|hours|open|where|located|services|area|areas|do you)\b/i.test(
        question,
      );
    if (kbTopic && allowed.has("get_business_info") && !done.has("get_business_info")) {
      return this.call("get_business_info", { query: question });
    }
    const kb = toolResults(req).find((r) => r.name === "get_business_info");
    const kbAnswer = kb ? bestSentence(kb.result, question ?? "") : undefined;

    // 4. Booking.
    if (h.offeredSlots.length && allowed.has("book_appointment") && !done.has("book_appointment")) {
      const pick = pickSlot(h.offeredSlots, lower);
      if (pick) return this.call("book_appointment", { slot_id: pick.id });
    }
    const booked = toolResults(req).find(
      (r) => r.name === "book_appointment" || r.name === "reschedule_appointment",
    );
    if (booked) {
      const r = safeJson(booked.result);
      if (r?.ok)
        return this.respond(`You're all set for ${String(r.label)}. We'll send a reminder before then.`, {
          next_state_suggestion: "BOOKED",
        });
      if (r?.reason === "confirming")
        return this.respond(
          `I'm confirming ${String(r.label)} with the calendar now and will text you as soon as it's locked in.`,
        );
      const alts = Array.isArray(r?.alternatives) ? (r.alternatives as Array<{ label: string }>) : [];
      if (alts.length) return this.respond(`That time was just taken. Would ${alts[0]!.label} work instead?`);
    }
    if (
      /\b(cancel)\b/.test(lower) &&
      h.hasAppointment &&
      allowed.has("cancel_appointment") &&
      !done.has("cancel_appointment")
    ) {
      return this.call("cancel_appointment", { reason: "lead asked" });
    }
    if (done.has("cancel_appointment"))
      return this.respond(
        "Your appointment is cancelled. Just reply whenever you'd like to pick a new time.",
      );
    if (
      /\b(reschedule|another time|different time)\b/.test(lower) &&
      h.hasAppointment &&
      allowed.has("get_available_slots") &&
      !done.has("get_available_slots")
    ) {
      return this.call("get_available_slots", {});
    }

    // 5. Qualification outcome.
    const required = h.questions.filter((q) => q.required);
    const missing = required.filter(
      (q) => fields[q.key] === undefined || fields[q.key] === null || fields[q.key] === "",
    );
    if (
      missing.length === 0 &&
      allowed.has("mark_qualified") &&
      !done.has("mark_qualified") &&
      !done.has("mark_disqualified")
    ) {
      return this.call("mark_qualified", {});
    }
    const qual = toolResults(req).find((r) => r.name === "mark_qualified");
    const qualErr = qual && safeJson(qual.result)?.error;
    if (
      qualErr &&
      allowed.has("mark_disqualified") &&
      !done.has("mark_disqualified") &&
      String(qualErr).includes("disqualif")
    ) {
      return this.call("mark_disqualified", { reason: String(qualErr) });
    }
    if (done.has("mark_disqualified")) {
      return this.respond(
        "Thanks for the details. It doesn't look like we're the right fit right now, but feel free to reach out anytime.",
      );
    }
    if (
      /\b(not now|not (?:looking|ready)|maybe (?:later|next year)|next year|no rush|just looking)\b/.test(
        lower,
      )
    ) {
      return this.respond("No problem at all. I'll check back in a little while.", {
        next_state_suggestion: "NURTURE",
      });
    }

    // 6. Offer times once qualified.
    const slotsResult = toolResults(req).find((r) => r.name === "get_available_slots");
    if (slotsResult) {
      const slots = (safeJson(slotsResult.result)?.slots as Array<{ label: string }> | undefined) ?? [];
      if (slots.length === 0)
        return this.respond(
          "I don't see open times in the next two weeks. Our team will reach out to schedule.",
          { handoff_reason: "unanswerable" },
        );
      return this.respond(
        `Great! I can set up a quick call. Which works best: ${slots.map((s) => s.label).join(", or ")}?`,
      );
    }
    if (
      (missing.length === 0 || h.state === "QUALIFIED" || h.state === "BOOKING") &&
      allowed.has("get_available_slots") &&
      !h.hasAppointment
    ) {
      return this.call("get_available_slots", {});
    }

    // 7. Otherwise ask the next question (answering a KB question first).
    const greeting =
      h.trigger === "new_lead"
        ? `Hi${h.leadName ? ` ${h.leadName.split(" ")[0]}` : ""}, thanks for reaching out to ${h.businessName}! `
        : "";
    const prefix = kbAnswer ? `${kbAnswer} ` : greeting;
    const next = missing[0];
    if (next) return this.respond(`${prefix}${next.prompt}`.trim());
    return this.respond(`${prefix}Is there anything else I can help with?`.trim());
  }
}

function toolResults(req: LlmRequest): Array<{ name: string; result: string }> {
  const out: Array<{ name: string; result: string }> = [];
  for (const m of req.messages) if (m.role === "tool") out.push({ name: m.name, result: m.content });
  return out;
}

function safeJson(s: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The knowledge-base sentence sharing the most words with the question (the first one on a tie). */
function bestSentence(kbResult: string, question: string): string | undefined {
  const r = safeJson(kbResult);
  const snippets = (r?.results as Array<{ content: string }> | undefined) ?? [];
  const sentences = snippets.flatMap((sn) => sn.content.match(/[^.!]+[.!]?/g) ?? []).map((s) => s.trim());
  if (!sentences.length) return undefined;
  const words = new Set(question.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const score = (s: string) => (s.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => words.has(w)).length;
  return sentences.reduce((best, s) => (score(s) > score(best) ? s : best), sentences[0]!);
}

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function pickSlot(slots: Array<{ id: string; label: string }>, lower: string) {
  if (/\b(first|1st|earliest|the first one)\b/.test(lower) || /^\s*1\s*$/.test(lower)) return slots[0];
  if (/\b(second|2nd)\b/.test(lower)) return slots[1];
  if (/\b(third|3rd|last one)\b/.test(lower)) return slots[2];
  for (const s of slots) {
    const label = s.label.toLowerCase();
    const day = WEEKDAYS.find((d) => label.startsWith(d));
    const time = label.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/);
    const dayHit = day && new RegExp(`\\b${day}`).test(lower);
    const timeHit = time && new RegExp(`\\b${time[1]}(:${time[2] ?? "00"})?\\s*${time[3]}`).test(lower);
    if ((dayHit && timeHit) || (timeHit && !WEEKDAYS.some((d) => new RegExp(`\\b${d}`).test(lower))))
      return s;
    if (dayHit && !/\d/.test(lower)) return s;
  }
  if (/\b(yes|sure|works|sounds good|perfect|ok|okay)\b/.test(lower) && slots.length === 1) return slots[0];
  return undefined;
}

/** Very small extractor for the seeded question types. */
function extractFields(h: MockHints, text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lower = text.toLowerCase();
  for (const q of h.questions) {
    if (q.type === "enum" && q.options) {
      if (q.key === "timeline") {
        const months = lower.match(/(\d+)\s*(month|mo)/);
        if (
          /\b(asap|right away|immediately|this month|next month)\b/.test(lower) ||
          (months && Number(months[1]) <= 3)
        )
          out[q.key] = q.options[0];
        else if (months && Number(months[1]) <= 6) out[q.key] = q.options[1];
        else if ((months && Number(months[1]) <= 12) || /\b(this year|later this year)\b/.test(lower))
          out[q.key] = q.options[2];
        else if (/\b(next year|no rush|a year)\b/.test(lower)) out[q.key] = q.options[3];
        continue;
      }
      const named = q.options.filter((o) => new RegExp(`\\b${o.toLowerCase()}(ing)?\\b`).test(lower));
      // "sell ... and buy" means both, as does the word itself.
      if (q.options.includes("both") && (/\bboth\b/.test(lower) || named.length > 1)) out[q.key] = "both";
      else if (named.length) out[q.key] = named[named.length - 1]!;
    } else if (q.type === "number") {
      const m = lower.match(/\$?\s*(\d[\d,.]*)\s*(k|m|million|thousand)?/);
      if (m && (m[2] || /\$/.test(m[0]) || Number(m[1]!.replace(/,/g, "")) >= 1000)) {
        let n = Number(m[1]!.replace(/,/g, ""));
        if (m[2] === "k" || m[2] === "thousand") n *= 1000;
        if (m[2] === "m" || m[2] === "million") n *= 1_000_000;
        if (Number.isFinite(n) && n > 0) out[q.key] = n;
      }
    } else if (q.type === "boolean") {
      if (/pre-?approved/.test(lower)) out[q.key] = !/\bnot\b[^.]*pre-?approved|\bno\b/.test(lower);
    } else if (q.type === "text" && q.key === "area") {
      const m = text.match(/\b(?:in|around|near)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/);
      if (m) out[q.key] = m[1];
    }
  }
  return out;
}

export type { LlmToolCall };
