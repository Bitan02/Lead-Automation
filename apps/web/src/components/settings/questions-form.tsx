"use client";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { send } from "@/lib/api";
import type { Question } from "@/lib/types";

const TYPES: Array<{ id: Question["type"]; label: string }> = [
  { id: "text", label: "Free text" },
  { id: "enum", label: "One of several choices" },
  { id: "number", label: "Number" },
  { id: "boolean", label: "Yes / no" },
  { id: "date", label: "Date" },
];

/** A machine key from the question text: "What's your budget?" -> "whats_your_budget". */
export const keyFrom = (prompt: string, taken: string[]) => {
  const base =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .replace(/^(\d)/, "q_$1")
      .slice(0, 32) || "question";
  let k = base;
  for (let i = 2; taken.includes(k); i++) k = `${base}_${i}`;
  return k;
};

export function QuestionsForm({
  initial,
  onSaved,
  submitLabel,
}: {
  initial: Question[];
  onSaved?: (q: Question[]) => void;
  submitLabel?: string;
}) {
  const [qs, setQs] = useState<Array<Question & { optionsText?: string }>>(
    initial.map((q) => ({ ...q, optionsText: q.options?.join(", ") })),
  );
  const s = useSave();
  const update = (i: number, patch: Partial<Question & { optionsText?: string }>) => {
    s.touch();
    setQs((cur) => cur.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  };
  const move = (i: number, d: -1 | 1) => {
    s.touch();
    setQs((cur) => {
      const next = [...cur];
      [next[i], next[i + d]] = [next[i + d]!, next[i]!];
      return next;
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const questions: Question[] = qs.map(({ optionsText, ...q }) => ({
      ...q,
      prompt: q.prompt.trim(),
      options:
        q.type === "enum"
          ? (optionsText ?? "")
              .split(",")
              .map((o) => o.trim())
              .filter(Boolean)
          : undefined,
    }));
    if (await s.run(() => send("PUT", "/v1/settings/qualification", { questions }))) onSaved?.(questions);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        The AI asks these naturally, one or two at a time, in this order, and skips any the lead already
        answered.
      </p>
      <ol className="flex flex-col gap-3">
        {qs.map((q, i) => (
          <li key={i} className="flex flex-col gap-3 rounded-lg border border-border bg-background p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">Question {i + 1}</span>
              <div className="flex gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Move question ${i + 1} up`}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp className="size-4" aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Move question ${i + 1} down`}
                  disabled={i === qs.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown className="size-4" aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Delete question ${i + 1}`}
                  onClick={() => (s.touch(), setQs(qs.filter((_, j) => j !== i)))}
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </div>
            </div>
            <Field label="Question" htmlFor={`q-${i}`}>
              <Input
                id={`q-${i}`}
                required
                minLength={3}
                maxLength={300}
                value={q.prompt}
                onChange={(e) => update(i, { prompt: e.target.value })}
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Answer type" htmlFor={`t-${i}`}>
                <Select
                  id={`t-${i}`}
                  value={q.type}
                  onChange={(e) => update(i, { type: e.target.value as Question["type"] })}
                >
                  {TYPES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Saved as" htmlFor={`k-${i}`} hint="Field name on the lead and in the CRM.">
                <Input
                  id={`k-${i}`}
                  required
                  pattern="[a-z][a-z0-9_]{0,39}"
                  value={q.key}
                  onChange={(e) => update(i, { key: e.target.value })}
                  className="font-mono"
                />
              </Field>
            </div>
            {q.type === "enum" && (
              <Field label="Choices" htmlFor={`o-${i}`} hint="Separate with commas, e.g. buy, sell, both.">
                <Input
                  id={`o-${i}`}
                  required
                  value={q.optionsText ?? ""}
                  onChange={(e) => update(i, { optionsText: e.target.value })}
                />
              </Field>
            )}
            <Switch
              checked={q.required}
              onChange={(x) => update(i, { required: x })}
              label="Required before booking"
            />
          </li>
        ))}
      </ol>
      {qs.length < 12 && (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          onClick={() => {
            s.touch();
            setQs([
              ...qs,
              {
                key: keyFrom(
                  `question ${qs.length + 1}`,
                  qs.map((x) => x.key),
                ),
                prompt: "",
                type: "text",
                required: true,
              },
            ]);
          }}
        >
          <Plus className="size-4" aria-hidden /> Add a question
        </Button>
      )}
      <SaveBar
        saving={s.saving}
        saved={s.saved}
        error={s.error}
        label={submitLabel}
        disabled={qs.length === 0}
      />
    </form>
  );
}
