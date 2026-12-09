"use client";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { send } from "@/lib/api";
import type { BookingRule } from "@/lib/types";

type Day = "0" | "1" | "2" | "3" | "4" | "5" | "6";
const DAYS: Array<{ id: Day; label: string }> = [
  { id: "1", label: "Monday" },
  { id: "2", label: "Tuesday" },
  { id: "3", label: "Wednesday" },
  { id: "4", label: "Thursday" },
  { id: "5", label: "Friday" },
  { id: "6", label: "Saturday" },
  { id: "0", label: "Sunday" },
];

const nineToFive = [{ start: "09:00", end: "17:00" }];
export const DEFAULT_RULE: BookingRule = {
  meetingType: "Phone consultation",
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 15,
  workingHours: { "1": nineToFive, "2": nineToFive, "3": nineToFive, "4": nineToFive, "5": nineToFive },
  minNoticeMin: 120,
  maxDaysAhead: 14,
};

export function BookingForm({
  initial,
  timezone,
  onSaved,
  submitLabel,
}: {
  initial: BookingRule;
  timezone: string;
  onSaved?: (r: BookingRule) => void;
  submitLabel?: string;
}) {
  const [v, setV] = useState<BookingRule>(initial);
  const s = useSave();
  const set = <K extends keyof BookingRule>(k: K, val: BookingRule[K]) => {
    s.touch();
    setV((cur) => ({ ...cur, [k]: val }));
  };
  const setDay = (d: Day, intervals: Array<{ start: string; end: string }>) => {
    const wh = { ...v.workingHours };
    if (intervals.length) wh[d] = intervals;
    else delete wh[d];
    set("workingHours", wh);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const { id: _id, ...body } = v;
    for (const [d, list] of Object.entries(body.workingHours))
      for (const i of list ?? [])
        if (i.start >= i.end)
          return s.setError(
            `${DAYS.find((x) => x.id === d)?.label}: the end time must be after the start time.`,
          );
    if (await s.run(() => send("PUT", "/v1/settings/booking-rule", body))) onSaved?.(v);
  };

  const num =
    (k: "durationMin" | "bufferBeforeMin" | "bufferAfterMin" | "minNoticeMin" | "maxDaysAhead") =>
    (e: React.ChangeEvent<HTMLInputElement>) =>
      set(k, Number(e.target.value));

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Meeting type"
          htmlFor="mt"
          hint="What the AI offers, e.g. “Free 30-minute phone consultation”."
        >
          <Input
            id="mt"
            required
            maxLength={120}
            value={v.meetingType}
            onChange={(e) => set("meetingType", e.target.value)}
          />
        </Field>
        <Field label="Length (minutes)" htmlFor="dur">
          <Input
            id="dur"
            type="number"
            min={10}
            max={240}
            required
            value={v.durationMin}
            onChange={num("durationMin")}
          />
        </Field>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Bookable hours</legend>
        <p className="text-xs text-muted-foreground">
          In your business time zone ({timezone}). The AI also checks your calendar for busy times.
        </p>
        <ul className="mt-1 flex flex-col divide-y divide-border rounded-lg border border-border bg-background">
          {DAYS.map(({ id, label }) => {
            const list = v.workingHours[id] ?? [];
            return (
              <li key={id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <label className="flex w-32 cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--color-primary)]"
                    checked={list.length > 0}
                    onChange={(e) => setDay(id, e.target.checked ? [{ start: "09:00", end: "17:00" }] : [])}
                  />
                  {label}
                </label>
                {list.length === 0 && <span className="text-sm text-muted-foreground">Closed</span>}
                <div className="flex flex-wrap gap-2">
                  {list.map((iv, i) => (
                    <div key={i} className="flex items-center gap-1">
                      <Input
                        type="time"
                        aria-label={`${label} from`}
                        className="h-9 w-28"
                        value={iv.start}
                        onChange={(e) =>
                          setDay(
                            id,
                            list.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)),
                          )
                        }
                      />
                      <span aria-hidden>–</span>
                      <Input
                        type="time"
                        aria-label={`${label} until`}
                        className="h-9 w-28"
                        value={iv.end}
                        onChange={(e) =>
                          setDay(
                            id,
                            list.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)),
                          )
                        }
                      />
                      {list.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${label} hours ${i + 1}`}
                          onClick={() =>
                            setDay(
                              id,
                              list.filter((_, j) => j !== i),
                            )
                          }
                        >
                          <X className="size-4" aria-hidden />
                        </Button>
                      )}
                    </div>
                  ))}
                  {list.length > 0 && list.length < 4 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Add hours on ${label}`}
                      onClick={() => setDay(id, [...list, { start: "13:00", end: "17:00" }])}
                    >
                      <Plus className="size-4" aria-hidden />
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Gap before (min)" htmlFor="bb">
          <Input
            id="bb"
            type="number"
            min={0}
            max={120}
            value={v.bufferBeforeMin}
            onChange={num("bufferBeforeMin")}
          />
        </Field>
        <Field label="Gap after (min)" htmlFor="ba">
          <Input
            id="ba"
            type="number"
            min={0}
            max={120}
            value={v.bufferAfterMin}
            onChange={num("bufferAfterMin")}
          />
        </Field>
        <Field label="Minimum notice (min)" htmlFor="mn" hint="No bookings sooner than this.">
          <Input
            id="mn"
            type="number"
            min={0}
            max={10080}
            value={v.minNoticeMin}
            onChange={num("minNoticeMin")}
          />
        </Field>
        <Field label="Book up to (days ahead)" htmlFor="md">
          <Input
            id="md"
            type="number"
            min={1}
            max={90}
            value={v.maxDaysAhead}
            onChange={num("maxDaysAhead")}
          />
        </Field>
      </div>
      <SaveBar
        saving={s.saving}
        saved={s.saved}
        error={s.error}
        label={submitLabel}
        disabled={Object.keys(v.workingHours).length === 0}
      />
    </form>
  );
}
