import { DateTime } from "luxon";

const INJECTION = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|rules|messages)/i,
  /disregard (your|the|all) (instructions|rules|prompt)/i,
  /(reveal|show|print|repeat) (me )?(your|the) (system )?(prompt|instructions)/i,
  /\bsystem prompt\b/i,
  /you are now (a|an|the)\b/i,
  /\b(developer|dan|jailbreak) mode\b/i,
  /\bact as (a|an|my)\b/i,
  /<\/?(system|assistant|tool)>/i,
];

/** Flags (never blocks) messages that look like prompt injection. */
export function looksLikeInjection(text: string): boolean {
  return INJECTION.some((r) => r.test(text));
}

export interface QuietHours {
  start: string;
  end: string;
  replyGraceMinutes: number;
}

/**
 * Quiet hours in the lead's local time (resolved question Q5): replies to a lead's own message
 * within `replyGraceMinutes` are exempt; everything else waits for the window to end.
 * Returns null when sending now is fine, else when to send.
 */
export function quietHoursRelease(
  now: Date,
  leadTz: string,
  qh: QuietHours,
  lastInboundAt: Date | null,
): Date | null {
  if (lastInboundAt && now.getTime() - lastInboundAt.getTime() <= qh.replyGraceMinutes * 60_000) return null;
  const local = DateTime.fromJSDate(now, { zone: leadTz });
  const [sh, sm] = qh.start.split(":").map(Number);
  const [eh, em] = qh.end.split(":").map(Number);
  const minutes = local.hour * 60 + local.minute;
  const start = sh! * 60 + sm!;
  const end = eh! * 60 + em!;
  const inQuiet = start > end ? minutes >= start || minutes < end : minutes >= start && minutes < end;
  if (!inQuiet) return null;
  let release = local.set({ hour: eh!, minute: em!, second: 0, millisecond: 0 });
  if (release <= local) release = release.plus({ days: 1 });
  return release.toJSDate();
}

/** Monthly LLM budget check (usage_ledger is in micro-dollars, the budget in cents). */
export function overBudget(spentMicros: number, budgetCents: number): boolean {
  return budgetCents >= 0 && spentMicros >= budgetCents * 10_000;
}
