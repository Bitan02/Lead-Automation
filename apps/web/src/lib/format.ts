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

export const usd = (n: number) =>
  n.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: n < 1 ? 4 : 2,
    maximumFractionDigits: n < 1 ? 4 : 2,
  });
