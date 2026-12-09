"use client";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { send } from "@/lib/api";
import type { AgentSettings } from "@/lib/types";

export const DEFAULT_AGENT = (businessName: string, email?: string): AgentSettings => ({
  businessName,
  businessSummary: "",
  tone: "friendly, concise, professional",
  discloseAi: true,
  hardRules: [],
  quietHours: { start: "21:00", end: "08:00", replyGraceMinutes: 5 },
  smsMaxChars: 320,
  handoffConfidenceThreshold: 55,
  handoffNotifyEmails: email ? [email] : [],
});

/**
 * Business profile and AI behaviour. `compact` hides the advanced fields (onboarding shows only
 * what a new user needs; the rest keeps its defaults).
 */
export function BusinessForm({
  initial,
  onSaved,
  compact = false,
  submitLabel,
}: {
  initial: AgentSettings;
  onSaved?: (v: AgentSettings) => void;
  compact?: boolean;
  submitLabel?: string;
}) {
  const [v, setV] = useState(initial);
  const [emails, setEmails] = useState(initial.handoffNotifyEmails.join(", "));
  const s = useSave();
  const set = <K extends keyof AgentSettings>(k: K, val: AgentSettings[K]) => {
    s.touch();
    setV((cur) => ({ ...cur, [k]: val }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body: AgentSettings = {
      ...v,
      hardRules: v.hardRules.map((r) => r.trim()).filter(Boolean),
      handoffNotifyEmails: emails
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    };
    if (await s.run(() => send("PUT", "/v1/settings/agent", body))) onSaved?.(body);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <Field label="Business name" htmlFor="businessName" hint="How the AI introduces your business.">
        <Input
          id="businessName"
          required
          maxLength={120}
          value={v.businessName}
          onChange={(e) => set("businessName", e.target.value)}
        />
      </Field>
      <Field
        label="What you do"
        htmlFor="summary"
        hint="Two or three sentences: services, area, who you help. The AI uses this to answer basic questions."
      >
        <Textarea
          id="summary"
          rows={3}
          maxLength={2000}
          value={v.businessSummary}
          onChange={(e) => set("businessSummary", e.target.value)}
        />
      </Field>
      <Field label="Tone" htmlFor="tone" hint="E.g. “warm, concise, professional; first names; no emojis”.">
        <Input
          id="tone"
          required
          maxLength={200}
          value={v.tone}
          onChange={(e) => set("tone", e.target.value)}
        />
      </Field>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Rules the AI must never break</legend>
        <p className="text-xs text-muted-foreground">
          E.g. “Never quote prices that aren&apos;t in the knowledge base.”
        </p>
        {v.hardRules.map((r, i) => (
          <div key={i} className="flex gap-2">
            <Input
              aria-label={`Rule ${i + 1}`}
              value={r}
              maxLength={300}
              onChange={(e) =>
                set(
                  "hardRules",
                  v.hardRules.map((x, j) => (j === i ? e.target.value : x)),
                )
              }
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove rule ${i + 1}`}
              onClick={() =>
                set(
                  "hardRules",
                  v.hardRules.filter((_, j) => j !== i),
                )
              }
            >
              <X className="size-4" aria-hidden />
            </Button>
          </div>
        ))}
        {v.hardRules.length < 20 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => set("hardRules", [...v.hardRules, ""])}
          >
            <Plus className="size-4" aria-hidden /> Add a rule
          </Button>
        )}
      </fieldset>

      <Field
        label="Who gets alerted when a lead needs a person"
        htmlFor="emails"
        hint="Email addresses, separated by commas. Empty means owners and admins."
      >
        <Input
          id="emails"
          value={emails}
          onChange={(e) => (s.touch(), setEmails(e.target.value))}
          placeholder="front-desk@yourbusiness.com"
        />
      </Field>

      {!compact && (
        <>
          <Switch
            checked={v.discloseAi}
            onChange={(x) => set("discloseAi", x)}
            label="Say it's an AI assistant in the first message"
            description="Recommended, and required by law in some places."
          />
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 text-sm font-medium">Quiet hours (the lead&apos;s local time)</legend>
            <Field label="From" htmlFor="qh-start">
              <Input
                id="qh-start"
                type="time"
                required
                value={v.quietHours.start}
                onChange={(e) => set("quietHours", { ...v.quietHours, start: e.target.value })}
              />
            </Field>
            <Field label="Until" htmlFor="qh-end">
              <Input
                id="qh-end"
                type="time"
                required
                value={v.quietHours.end}
                onChange={(e) => set("quietHours", { ...v.quietHours, end: e.target.value })}
              />
            </Field>
            <Field label="Reply anyway within (min)" htmlFor="qh-grace" hint="If the lead just wrote to us.">
              <Input
                id="qh-grace"
                type="number"
                min={0}
                max={60}
                value={v.quietHours.replyGraceMinutes}
                onChange={(e) =>
                  set("quietHours", { ...v.quietHours, replyGraceMinutes: Number(e.target.value) })
                }
              />
            </Field>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Longest SMS reply (characters)"
              htmlFor="sms"
              hint="160–1600. Long texts cost more segments."
            >
              <Input
                id="sms"
                type="number"
                min={160}
                max={1600}
                value={v.smsMaxChars}
                onChange={(e) => set("smsMaxChars", Number(e.target.value))}
              />
            </Field>
            <Field
              label="Hand off below confidence (%)"
              htmlFor="conf"
              hint="When the AI is less sure than this, a person takes over."
            >
              <Input
                id="conf"
                type="number"
                min={0}
                max={100}
                value={v.handoffConfidenceThreshold}
                onChange={(e) => set("handoffConfidenceThreshold", Number(e.target.value))}
              />
            </Field>
          </div>
        </>
      )}
      <SaveBar saving={s.saving} saved={s.saved} error={s.error} label={submitLabel} />
    </form>
  );
}
