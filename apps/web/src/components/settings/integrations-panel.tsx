"use client";
import { CalendarDays, CheckCircle2, CircleAlert, Database } from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { errorMessage, send } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import type { Integration } from "@/lib/types";

const PROVIDER: Record<string, string> = {
  mock: "Built-in test calendar",
  google: "Google Calendar",
  calcom: "Cal.com",
  hubspot: "HubSpot",
};

/** Calendar and CRM connections. Secrets go to the API once and are never shown again. */
export function IntegrationsPanel({ compact = false }: { compact?: boolean }) {
  const { data, reload, error } = useApi<{ items: Integration[] }>("/v1/integrations");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Back from Google's consent screen: /settings/integrations?calendar=connected|error&reason=...
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const c = q.get("calendar");
    if (c === "connected") setNotice({ ok: true, text: "Google Calendar connected." });
    else if (c === "error")
      setNotice({
        ok: false,
        text: `Google Calendar wasn't connected${q.get("reason") ? ` (${q.get("reason")?.replace(/_/g, " ")})` : ""}.`,
      });
  }, []);

  const calendar = data?.items.find((i) => i.kind === "calendar");
  const crm = data?.items.find((i) => i.kind === "crm");

  return (
    <div className="flex flex-col gap-5">
      {notice && (
        <p
          role="status"
          className={
            notice.ok
              ? "rounded-md bg-success-soft px-3 py-2 text-sm text-success-soft-foreground"
              : "rounded-md bg-red-50 px-3 py-2 text-sm text-red-800"
          }
        >
          {notice.text}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CalendarDays className="size-5 text-primary" aria-hidden /> Calendar
          </CardTitle>
          <CardDescription>
            Where the AI books appointments. It checks free/busy before offering any time.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Current row={calendar} onDisconnected={reload} />
          <div className="flex flex-wrap gap-2">
            <Button asChild variant={calendar?.provider === "google" ? "outline" : "default"}>
              <a href="/v1/integrations/google/connect">
                {calendar?.provider === "google" ? "Reconnect Google Calendar" : "Connect Google Calendar"}
              </a>
            </Button>
          </div>
          {!compact && <CalcomForm onConnected={reload} />}
        </CardContent>
      </Card>

      {!compact && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Database className="size-5 text-primary" aria-hidden /> CRM
            </CardTitle>
            <CardDescription>
              New leads, stages, meetings and handoff notes sync to your CRM in the background.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Current row={crm} onDisconnected={reload} />
            <HubspotForm onConnected={reload} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function Current({ row, onDisconnected }: { row: Integration | undefined; onDisconnected: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!row || row.status === "disconnected")
    return <p className="text-sm text-muted-foreground">Not connected.</p>;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
      <div className="flex items-center gap-2 text-sm">
        {row.status === "connected" ? (
          <CheckCircle2 className="size-4 text-success" aria-hidden />
        ) : (
          <CircleAlert className="size-4 text-red-600" aria-hidden />
        )}
        <span className="font-medium">{PROVIDER[row.provider] ?? row.provider}</span>
        {row.accountEmail && <span className="text-muted-foreground">{row.accountEmail}</span>}
        {row.status === "error" ? (
          <Badge tone="red">Needs reconnecting</Badge>
        ) : (
          <Badge tone="green">Connected</Badge>
        )}
        {row.provider === "mock" && (
          <span className="text-xs text-muted-foreground">(for testing only; no real calendar)</span>
        )}
      </div>
      {row.provider !== "mock" && (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={async () => {
            if (
              !window.confirm(
                `Disconnect ${PROVIDER[row.provider] ?? row.provider}? Its stored credentials are deleted.`,
              )
            )
              return;
            setBusy(true);
            try {
              await send("DELETE", `/v1/integrations/${row.id}`);
              onDisconnected();
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          Disconnect
        </Button>
      )}
      {error && <p className="w-full text-xs text-destructive">{error}</p>}
    </div>
  );
}

function CalcomForm({ onConnected }: { onConnected: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [eventTypeId, setEventTypeId] = useState("");
  const s = useSave();
  return (
    <details className="rounded-md border border-border">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">Use Cal.com instead</summary>
      <form
        className="flex flex-col gap-3 border-t border-border p-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await s.run(() =>
            send("POST", "/v1/integrations/calcom", {
              apiKey,
              ...(eventTypeId ? { eventTypeId: Number(eventTypeId) } : {}),
            }),
          );
          if (ok) {
            setApiKey("");
            onConnected();
          }
        }}
      >
        <Field label="Cal.com API key" htmlFor="cal-key" hint="Cal.com → Settings → Developer → API keys.">
          <Input
            id="cal-key"
            type="password"
            autoComplete="off"
            required
            minLength={10}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </Field>
        <Field
          label="Event type id (optional)"
          htmlFor="cal-et"
          hint="Leave empty if you have one event type; otherwise we'll list them."
        >
          <Input
            id="cal-et"
            inputMode="numeric"
            pattern="[0-9]*"
            value={eventTypeId}
            onChange={(e) => setEventTypeId(e.target.value)}
          />
        </Field>
        <SaveBar saving={s.saving} saved={s.saved} error={s.error} label="Connect Cal.com" />
      </form>
    </details>
  );
}

function HubspotForm({ onConnected }: { onConnected: () => void }) {
  const [serviceKey, setKey] = useState("");
  const [pipelineId, setPipeline] = useState("");
  const s = useSave();
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const ok = await s.run(() =>
          send("POST", "/v1/integrations/hubspot", { serviceKey, ...(pipelineId ? { pipelineId } : {}) }),
        );
        if (ok) {
          setKey("");
          onConnected();
        }
      }}
    >
      <Field
        label="HubSpot service key"
        htmlFor="hs-key"
        hint="HubSpot → Development → Keys → Service keys. Scopes: contacts read/write, deals read/write, contact schemas write, owners read."
      >
        <Input
          id="hs-key"
          type="password"
          autoComplete="off"
          required
          minLength={10}
          value={serviceKey}
          onChange={(e) => setKey(e.target.value)}
          placeholder="pat-na1-…"
        />
      </Field>
      <Field
        label="Deal pipeline id (optional)"
        htmlFor="hs-pipe"
        hint="Defaults to your “default” pipeline."
      >
        <Input id="hs-pipe" value={pipelineId} onChange={(e) => setPipeline(e.target.value)} />
      </Field>
      <SaveBar saving={s.saving} saved={s.saved} error={s.error} label="Connect HubSpot" />
    </form>
  );
}
