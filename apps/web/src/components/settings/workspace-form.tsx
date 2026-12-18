"use client";
import { Copy } from "lucide-react";
import { useMemo, useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { send } from "@/lib/api";
import type { Settings } from "@/lib/types";

/** Public base URL of the API, where lead forms and webhooks post. */
export const PUBLIC_API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export function WorkspaceForm({
  settings,
  canWrite,
  onSaved,
}: {
  settings: Settings;
  canWrite: boolean;
  onSaved?: () => void;
}) {
  // Keep the saved zone selectable even if this browser lists it under another name.
  const saved = settings.organization.timezone;
  const zones = useMemo(() => {
    const all = Intl.supportedValuesOf("timeZone");
    return all.includes(saved) ? all : [saved, ...all];
  }, [saved]);
  const [name, setName] = useState(settings.organization.name);
  const [timezone, setTimezone] = useState(settings.organization.timezone);
  const [budget, setBudget] = useState(String(settings.organization.monthlyLlmBudgetCents / 100));
  const s = useSave();

  return (
    <div className="flex flex-col gap-5">
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await s.run(() =>
            send("PATCH", "/v1/organization", {
              name,
              timezone,
              monthlyLlmBudgetCents: Math.round(Number(budget) * 100),
            }),
          );
          if (ok) onSaved?.();
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Workspace name" htmlFor="org-name">
            <Input
              id="org-name"
              required
              maxLength={120}
              value={name}
              disabled={!canWrite}
              onChange={(e) => (s.touch(), setName(e.target.value))}
            />
          </Field>
          <Field label="Business time zone" htmlFor="org-tz" hint="Used for booking hours and analytics.">
            <Select
              id="org-tz"
              value={timezone}
              disabled={!canWrite}
              onChange={(e) => (s.touch(), setTimezone(e.target.value))}
            >
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Monthly AI budget (USD)"
            htmlFor="org-budget"
            hint="At 80% we email you; when it runs out, new conversations go to your team."
          >
            <Input
              id="org-budget"
              type="number"
              min={0}
              step="1"
              value={budget}
              disabled={!canWrite}
              onChange={(e) => (s.touch(), setBudget(e.target.value))}
            />
          </Field>
        </div>
        {canWrite && <SaveBar saving={s.saving} saved={s.saved} error={s.error} />}
      </form>
      <ChannelsCard settings={settings} />
    </div>
  );
}

export function ChannelsCard({ settings }: { settings: Settings }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(text);
    setTimeout(() => setCopied(null), 1500);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Where leads come from</CardTitle>
        <CardDescription>
          Your numbers and addresses, and the endpoint your website form posts to.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        <div>
          <p className="mb-1 font-medium">Messaging</p>
          {settings.channels.length ? (
            <ul className="flex flex-col gap-1">
              {settings.channels.map((c) => (
                <li key={`${c.channel}:${c.address}`}>
                  <span className="inline-block w-20 uppercase text-muted-foreground">{c.channel}</span>
                  <span className="font-mono">{c.address}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              No number or inbox assigned yet. Your provider sets these up (see the runbook: Connecting Twilio
              / Resend).
            </p>
          )}
        </div>
        <div>
          <p className="mb-1 font-medium">Lead forms and webhooks</p>
          <ul className="flex flex-col gap-2">
            {settings.leadSources.map((src) => {
              const url = `${PUBLIC_API_URL}/webhooks/leads/${src.publicKey}`;
              return (
                <li key={src.id} className="flex flex-col gap-1 rounded-md border border-border p-2">
                  <span className="font-medium">
                    {src.name} <span className="text-xs font-normal text-muted-foreground">({src.kind})</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs">
                      POST {url}
                    </code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Copy ${src.name} URL`}
                      onClick={() => copy(url)}
                    >
                      <Copy className="size-4" aria-hidden />
                      <span className="sr-only" role="status">
                        {copied === url ? "Copied" : ""}
                      </span>
                    </Button>
                    {copied === url && <span className="text-xs text-success-soft-foreground">Copied</span>}
                  </span>
                </li>
              );
            })}
            {settings.leadSources.length === 0 && (
              <li className="text-muted-foreground">
                A website form endpoint is created when you finish setup.
              </li>
            )}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}
