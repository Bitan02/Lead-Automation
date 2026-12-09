import type { Channel } from "@repo/shared";

export type IssueCode = "too_long" | "multiple_questions" | "unsupported_number" | "unknown_time" | "empty";

export interface Issue {
  code: IssueCode;
  detail: string;
}

export interface ReplyCheckInput {
  reply: string;
  channel: Channel;
  maxChars: number;
  /** Text the reply may draw numbers and times from: KB snippets, tool results, business summary. */
  facts: string[];
  /** What the lead wrote (echoing their own budget back is fine). */
  leadText: string;
  /** Labels of slots offered in this conversation. */
  offeredLabels: string[];
}

const MONEY =
  /\$\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|million|thousand)?\b|\b\d[\d,]*(?:\.\d+)?\s?(?:k|m|million|thousand|dollars|usd)\b|\b\d+(?:\.\d+)?\s?%/gi;
const BIG_NUMBER = /\b\d{1,3}(?:,\d{3})+\b|\b\d{3,}\b/g;
const TIME = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/gi;

function moneyValue(token: string): number | null {
  const t = token.toLowerCase().replace(/[$,\s]/g, "");
  const m = t.match(/^(\d+(?:\.\d+)?)(k|m|million|thousand|dollars|usd|%)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (m[2] === "k" || m[2] === "thousand") return n * 1e3;
  if (m[2] === "m" || m[2] === "million") return n * 1e6;
  return n;
}

function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const tok of text.match(MONEY) ?? []) {
    const v = moneyValue(tok);
    if (v !== null) out.add(v);
  }
  for (const tok of text.match(BIG_NUMBER) ?? []) out.add(Number(tok.replace(/,/g, "")));
  for (const tok of text.match(/\b\d+(?:\.\d+)?\b/g) ?? []) out.add(Number(tok));
  return out;
}

function timesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TIME))
    out.push(`${Number(m[1])}:${m[2] ?? "00"}${m[3]!.replace(/\./g, "").toLowerCase()}`);
  return out;
}

/** Code checks on a drafted reply (ARCHITECTURE 6.1, post-LLM guards). */
export function checkReply(i: ReplyCheckInput): Issue[] {
  const issues: Issue[] = [];
  const reply = i.reply.trim();
  if (!reply) return [{ code: "empty", detail: "reply is empty" }];
  if (i.channel !== "email" && reply.length > i.maxChars)
    issues.push({ code: "too_long", detail: `${reply.length} > ${i.maxChars} characters` });
  const questions = (reply.match(/\?/g) ?? []).length;
  if (questions > 1) issues.push({ code: "multiple_questions", detail: `${questions} questions` });

  // Times: anything that looks like a clock time must be one we offered (or a known fact).
  const allowedTimes = new Set([...i.offeredLabels, ...i.facts].flatMap(timesIn));
  const badTimes = timesIn(reply).filter((t) => !allowedTimes.has(t));
  if (badTimes.length)
    issues.push({ code: "unknown_time", detail: `times not offered: ${badTimes.join(", ")}` });

  // Money and large numbers must come from facts or the lead's own words. Times are excluded.
  const withoutTimes = reply.replace(TIME, " ");
  const known = numbersIn([...i.facts, i.leadText, ...i.offeredLabels].join(" \n "));
  const claims = [
    ...(withoutTimes.match(MONEY) ?? []).map((t) => ({ t, v: moneyValue(t) })),
    ...(withoutTimes.match(BIG_NUMBER) ?? []).map((t) => ({ t, v: Number(t.replace(/,/g, "")) })),
  ];
  const unsupported = claims.filter((c) => c.v !== null && !known.has(c.v)).map((c) => c.t.trim());
  if (unsupported.length)
    issues.push({
      code: "unsupported_number",
      detail: `not in the knowledge base or tool results: ${[...new Set(unsupported)].join(", ")}`,
    });
  return issues;
}

/** Last resort for length: cut at a sentence boundary (or a word) within the limit. */
export function trimToLimit(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.match(/^[\s\S]*[.!?](?=\s|$)/);
  if (sentence && sentence[0].length >= max * 0.5) return sentence[0].trim();
  return cut.replace(/\s+\S*$/, "").trim() + "…";
}

/** Keep everything up to and including the first question. */
export function keepFirstQuestion(text: string): string {
  const i = text.indexOf("?");
  return i === -1 ? text : text.slice(0, i + 1).trim();
}

export function aiDisclosure(businessName: string): string {
  return `AI assistant for ${businessName}: `;
}

export const HOLDING_REPLY =
  "Thanks for your patience. A member of our team will follow up with you shortly.";
