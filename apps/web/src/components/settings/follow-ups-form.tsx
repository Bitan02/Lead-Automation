"use client";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { send } from "@/lib/api";
import type { Settings } from "@/lib/types";

const UNITS = [
  { id: "hours", label: "hours", min: 60 },
  { id: "days", label: "days", min: 1440 },
] as const;

const split = (minutes: number) =>
  minutes % 1440 === 0
    ? { n: minutes / 1440, unit: "days" as const }
    : { n: Math.max(1, Math.round(minutes / 60)), unit: "hours" as const };

export function FollowUpsForm({ initial }: { initial: Settings["followUps"] }) {
  const [active, setActive] = useState(initial.active);
  const [steps, setSteps] = useState(
    initial.steps.map((st) => ({ ...split(st.delayMinutes), hint: st.templateHint })),
  );
  const s = useSave();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    await s.run(() =>
      send("PUT", "/v1/settings/follow-ups", {
        active,
        steps: steps.map((st) => ({
          delayMinutes: st.n * UNITS.find((u) => u.id === st.unit)!.min,
          templateHint: st.hint,
        })),
      }),
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <Switch
        checked={active}
        onChange={(x) => (s.touch(), setActive(x))}
        label="Nudge leads who stop replying"
        description="Stops as soon as the lead writes, books, opts out, or a person takes over. Quiet hours apply."
      />
      <ol className="flex flex-col gap-3">
        {steps.map((st, i) => (
          <li
            key={i}
            className="grid gap-3 rounded-lg border border-border bg-background p-4 sm:grid-cols-[auto_1fr_auto] sm:items-end"
          >
            <Field label={`Nudge ${i + 1} after`} htmlFor={`d-${i}`}>
              <div className="flex gap-2">
                <Input
                  id={`d-${i}`}
                  type="number"
                  min={1}
                  max={60}
                  className="w-20"
                  value={st.n}
                  onChange={(e) => (
                    s.touch(),
                    setSteps(steps.map((x, j) => (j === i ? { ...x, n: Number(e.target.value) } : x)))
                  )}
                />
                <Select
                  aria-label={`Nudge ${i + 1} unit`}
                  value={st.unit}
                  onChange={(e) => (
                    s.touch(),
                    setSteps(
                      steps.map((x, j) => (j === i ? { ...x, unit: e.target.value as "hours" | "days" } : x)),
                    )
                  )}
                >
                  {UNITS.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </Select>
              </div>
            </Field>
            <Field label="What it should say" htmlFor={`h-${i}`} hint="A direction for the AI, not a script.">
              <Input
                id={`h-${i}`}
                maxLength={200}
                value={st.hint}
                placeholder="e.g. gentle check-in"
                onChange={(e) => (
                  s.touch(),
                  setSteps(steps.map((x, j) => (j === i ? { ...x, hint: e.target.value } : x)))
                )}
              />
            </Field>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Delete nudge ${i + 1}`}
              onClick={() => (s.touch(), setSteps(steps.filter((_, j) => j !== i)))}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </li>
        ))}
      </ol>
      <p className="text-xs text-muted-foreground">
        Each delay counts from the previous message. WhatsApp nudges are skipped once 24 hours have passed
        since the lead&apos;s last message.
      </p>
      {steps.length < 6 && (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          onClick={() => (s.touch(), setSteps([...steps, { n: 3, unit: "days", hint: "" }]))}
        >
          <Plus className="size-4" aria-hidden /> Add a nudge
        </Button>
      )}
      <SaveBar saving={s.saving} saved={s.saved} error={s.error} />
    </form>
  );
}
