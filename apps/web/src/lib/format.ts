import type { Stage } from "./types";

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "2 min ago", "yesterday", or a date for older times. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86_400) return rtf.format(Math.round(s / 3600), "hour");
  if (abs < 7 * 86_400) return rtf.format(Math.round(s / 86_400), "day");
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

export const leadName = (l: { name: string | null; phone: string | null; email: string | null }) =>
  l.name ?? l.phone ?? l.email ?? "Unknown lead";

export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "–";
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

export const STAGE_LABEL: Record<Stage, string> = {
  NEW: "New",
  ENGAGED: "Engaged",
  QUALIFYING: "Qualifying",
  QUALIFIED: "Qualified",
  BOOKING: "Booking",
  BOOKED: "Booked",
  NURTURE: "Nurture",
  DISQUALIFIED: "Disqualified",
  HANDOFF: "Needs a person",
  OPTED_OUT: "Opted out",
};

/** "$0.00" for nothing, 4 decimals only for real sub-cent amounts, else cents. */
export function usd(n: number): string {
  const small = n > 0 && n < 0.01;
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: small ? 4 : 2,
    maximumFractionDigits: small ? 4 : 2,
  });
}

export const CHANNEL_LABEL = { sms: "SMS", whatsapp: "WhatsApp", email: "Email" } as const;

/** "budget_usd" -> "Budget", "move_timeline" -> "Move timeline". */
export function fieldLabel(key: string): string {
  const k = key.replace(/_(usd|at|id)$/, "").replace(/_/g, " ");
  return k.charAt(0).toUpperCase() + k.slice(1);
}

/** A lead field's value for people: money as dollars, booleans as Yes/No. */
export function fieldValue(key: string, v: unknown): string {
  if (typeof v === "number" && key.endsWith("_usd"))
    return v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}
