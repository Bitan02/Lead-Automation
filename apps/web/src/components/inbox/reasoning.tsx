"use client";
import { AlertTriangle, ChevronRight, ExternalLink, Wrench } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { STAGE_LABEL, time, usd } from "@/lib/format";
import type { AgentRun } from "@/lib/types";

const OUTCOME: Record<string, { label: string; tone: BadgeTone }> = {
  replied: { label: "Replied", tone: "green" },
  handoff: { label: "Handed to staff", tone: "amber" },
  guardrail_blocked: { label: "Blocked by guardrail", tone: "red" },
  error: { label: "Error", tone: "red" },
  skipped: { label: "Skipped", tone: "neutral" },
  opted_out: { label: "Opted out", tone: "neutral" },
};

const TRIGGER: Record<string, string> = {
  inbound: "Lead message",
  new_lead: "New lead",
  follow_up: "Follow-up",
  reminder: "Reminder",
  sandbox: "Test chat",
};

/** Optional link to a trace viewer, e.g. http://localhost:16686/trace/{traceId} (Jaeger). */
const TRACE_URL = process.env.NEXT_PUBLIC_TRACE_URL;

/** The AI's turns on a conversation: why it said what it said. Newest first. */
export function ReasoningPanel({ runs, loading }: { runs: AgentRun[] | undefined; loading: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border px-4 py-3">
        <h2 className="font-semibold">AI reasoning</h2>
        <p className="text-xs text-muted-foreground">
          Each AI turn: what triggered it, the tools it used and what it decided.
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3" aria-busy={loading}>
        {runs?.length === 0 && (
          <p className="p-3 text-sm text-muted-foreground">
            The AI hasn&apos;t run on this conversation yet.
          </p>
        )}
        <ol className="flex flex-col gap-3">
          {runs?.map((r) => (
            <RunCard key={r.id} r={r} />
          ))}
        </ol>
      </div>
    </div>
  );
}

function RunCard({ r }: { r: AgentRun }) {
  const o = OUTCOME[r.outcome ?? ""] ?? { label: r.outcome ?? "Running…", tone: "neutral" as const };
  const out = r.output ?? {};
  const extracted = (out.extracted_fields ?? {}) as Record<string, unknown>;
  const sent = typeof out.sent === "string" ? out.sent : null;
  const reason =
    typeof out.reason === "string" ? out.reason : typeof out.reasoning === "string" ? out.reasoning : null;
  const flagged = r.guardrailResults.filter((g) => g.result && g.result !== "pass" && g.result !== "ok");
  return (
    <li className="rounded-lg border border-border bg-background p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone={o.tone}>{o.label}</Badge>
          <span className="text-xs text-muted-foreground">{TRIGGER[r.trigger] ?? r.trigger}</span>
        </div>
        <time dateTime={r.createdAt} className="text-xs text-muted-foreground">
          {time(r.createdAt)}
        </time>
      </div>

      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Stage</dt>
        <dd>
          {STAGE_LABEL[r.stateBefore]}
          {r.stateAfter && r.stateAfter !== r.stateBefore ? ` → ${STAGE_LABEL[r.stateAfter]}` : ""}
        </dd>
        {r.confidence !== null && (
          <>
            <dt className="text-muted-foreground">Confidence</dt>
            <dd>{Math.round(r.confidence * 100)}%</dd>
          </>
        )}
        <dt className="text-muted-foreground">Model</dt>
        <dd className="truncate" title={`${r.provider} · ${r.model} · prompt ${r.promptVersion}`}>
          {r.model}
        </dd>
        <dt className="text-muted-foreground">Time · cost</dt>
        <dd>
          {r.latencyMs !== null ? `${(r.latencyMs / 1000).toFixed(1)} s` : "–"} ·{" "}
          {usd(r.costMicros / 1_000_000)}
        </dd>
      </dl>

      {reason && <p className="mt-2 rounded-md bg-muted px-2 py-1.5 text-xs">{reason}</p>}

      {Object.keys(extracted).length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-medium">Learned about the lead</p>
          <ul className="mt-1 flex flex-wrap gap-1">
            {Object.entries(extracted).map(([k, v]) => (
              <li key={k}>
                <Badge tone="indigo">
                  {k}: {String(v)}
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      )}

      {r.tools.length > 0 && (
        <div className="mt-2 flex flex-col gap-1">
          <p className="text-xs font-medium">Tools</p>
          {r.tools.map((t, i) => (
            <details key={i} className="group rounded-md border border-border">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50">
                <ChevronRight
                  className="size-3 transition-transform group-open:rotate-90 motion-reduce:transition-none"
                  aria-hidden
                />
                <Wrench className="size-3 text-muted-foreground" aria-hidden />
                <span className="font-mono">{t.name}</span>
                {t.status !== "ok" && <Badge tone="red">{t.status}</Badge>}
                {t.latencyMs !== null && (
                  <span className="ml-auto text-muted-foreground">{t.latencyMs} ms</span>
                )}
              </summary>
              <div className="grid gap-1 border-t border-border p-2">
                <Json label="Input" value={t.input} />
                <Json label="Result" value={t.output} />
              </div>
            </details>
          ))}
        </div>
      )}

      {flagged.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-800">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          Guardrails: {flagged.map((g) => String(g.check ?? g.name ?? "check")).join(", ")}
        </p>
      )}
      {r.error && <p className="mt-2 text-xs text-destructive">{r.error}</p>}
      {sent && (
        <p className="mt-2 border-l-2 border-primary/40 pl-2 text-xs text-muted-foreground">
          Sent: <span className="text-foreground">{sent}</span>
        </p>
      )}
      {TRACE_URL && r.traceId && (
        <a
          href={TRACE_URL.replace("{traceId}", r.traceId)}
          target="_blank"
          rel="noreferrer"
          className="mt-2 inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          Open trace <ExternalLink className="size-3" aria-hidden />
        </a>
      )}
    </li>
  );
}

function Json({ label, value }: { label: string; value: unknown }) {
  return (
    <div>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <pre className="max-h-48 overflow-auto rounded bg-muted p-2 text-[11px] leading-snug">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}
