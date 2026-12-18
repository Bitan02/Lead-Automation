"use client";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CalendarCheck,
  CalendarClock,
  CalendarSearch,
  CalendarX,
  ChevronRight,
  ExternalLink,
  Hand,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  UserPen,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Skeleton } from "@/components/page";
import { fieldLabel, fieldValue, STAGE_LABEL, time, usd } from "@/lib/format";
import type { AgentRun } from "@/lib/types";
import { cn } from "@/lib/utils";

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

/** What each tool means, in words a business owner would use. */
const TOOL: Record<string, { label: string; icon: LucideIcon }> = {
  update_lead_fields: { label: "Saved the lead's answers", icon: UserPen },
  get_business_info: { label: "Looked up your business info", icon: BookOpen },
  mark_qualified: { label: "Marked the lead as qualified", icon: ThumbsUp },
  mark_disqualified: { label: "Marked the lead as not a fit", icon: ThumbsDown },
  request_human_handoff: { label: "Asked a person to take over", icon: Hand },
  get_available_slots: { label: "Checked the calendar", icon: CalendarSearch },
  book_appointment: { label: "Booked the call", icon: CalendarCheck },
  reschedule_appointment: { label: "Moved the call", icon: CalendarClock },
  cancel_appointment: { label: "Cancelled the call", icon: CalendarX },
};

/** Optional link to a trace viewer, e.g. http://localhost:16686/trace/{traceId} (Jaeger). */
const TRACE_URL = process.env.NEXT_PUBLIC_TRACE_URL;

/** The AI's turns on a conversation: why it said what it said. Newest first. */
export function ReasoningPanel({ runs, loading }: { runs: AgentRun[] | undefined; loading: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border px-5 py-4">
        <h2 className="flex items-center gap-2 font-semibold">
          <Sparkles className="size-4 text-primary" aria-hidden />
          AI reasoning
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Why the AI said what it said: what prompted each reply, the steps it took and what it decided.
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto bg-canvas p-4" aria-busy={loading}>
        {loading && !runs && (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-40 rounded-xl" />
            <Skeleton className="h-40 rounded-xl" />
          </div>
        )}
        {runs?.length === 0 && (
          <p className="rounded-xl border border-dashed border-border-strong bg-background p-6 text-center text-sm text-muted-foreground">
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
  const moved = r.stateAfter && r.stateAfter !== r.stateBefore;
  const confidence = r.confidence !== null ? Math.round(r.confidence * 100) : null;
  return (
    <li className="animate-fade-in rounded-xl border border-border bg-background p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone={o.tone}>{o.label}</Badge>
          <span className="text-xs text-muted-foreground">after: {TRIGGER[r.trigger] ?? r.trigger}</span>
        </div>
        <time dateTime={r.createdAt} className="text-xs text-subtle-foreground">
          {time(r.createdAt)}
        </time>
      </div>

      <div className="mt-3 flex items-center gap-2 text-xs">
        <span className="rounded-md bg-muted px-2 py-1 font-medium">{STAGE_LABEL[r.stateBefore]}</span>
        {moved && (
          <>
            <ArrowRight className="size-3.5 text-subtle-foreground" aria-label="moved to" />
            <span className="rounded-md bg-primary-soft px-2 py-1 font-semibold text-primary-soft-foreground">
              {STAGE_LABEL[r.stateAfter!]}
            </span>
          </>
        )}
      </div>

      {reason && <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-xs leading-relaxed">{reason}</p>}

      {r.tools.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 text-xs font-semibold text-muted-foreground">What it did</p>
          <ol className="flex flex-col gap-1">
            {r.tools.map((t, i) => {
              const meta = TOOL[t.name] ?? { label: t.name, icon: Wrench };
              const Icon = meta.icon;
              return (
                <li key={i}>
                  <details className="group rounded-lg border border-border">
                    <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                      <span className="flex size-5 shrink-0 items-center justify-center rounded bg-primary-soft text-primary">
                        <Icon className="size-3" aria-hidden />
                      </span>
                      <span className="font-medium">{meta.label}</span>
                      {t.status !== "ok" && <Badge tone="red">{t.status}</Badge>}
                      <span className="ml-auto flex items-center gap-1 text-subtle-foreground">
                        {t.latencyMs !== null && `${t.latencyMs} ms`}
                        <ChevronRight
                          className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none"
                          aria-hidden
                        />
                      </span>
                    </summary>
                    <div className="grid gap-2 border-t border-border p-2.5">
                      <p className="font-mono text-[11px] text-subtle-foreground">{t.name}</p>
                      <Json label="Input" value={t.input} />
                      <Json label="Result" value={t.output} />
                    </div>
                  </details>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {Object.keys(extracted).length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 text-xs font-semibold text-muted-foreground">Learned about the lead</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-muted/60 px-3 py-2 text-xs">
            {Object.entries(extracted).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-foreground">{fieldLabel(k)}</dt>
                <dd className="font-medium">{fieldValue(k, v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {flagged.length > 0 && (
        <p className="mt-3 flex items-start gap-1.5 rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Safety checks flagged: {flagged.map((g) => String(g.check ?? g.name ?? "check")).join(", ")}
        </p>
      )}
      {r.error && <p className="mt-3 text-xs font-medium text-destructive">{r.error}</p>}
      {sent && (
        <div className="mt-3 border-l-2 border-primary pl-3">
          <p className="text-xs font-semibold text-muted-foreground">Sent to the lead</p>
          <p className="mt-0.5 text-xs leading-relaxed">{sent}</p>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3 text-xs text-muted-foreground">
        {confidence !== null && (
          <span className="flex items-center gap-2" title="How sure the AI was about this reply">
            Confidence
            <span
              className="h-1.5 w-14 overflow-hidden rounded-full bg-muted"
              role="meter"
              aria-label="Confidence"
              aria-valuenow={confidence}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span
                className={cn(
                  "block h-full rounded-full",
                  confidence >= 80 ? "bg-success" : confidence >= 50 ? "bg-warning" : "bg-destructive",
                )}
                style={{ width: `${confidence}%` }}
              />
            </span>
            <span className="font-semibold text-foreground">{confidence}%</span>
          </span>
        )}
        <span>{r.latencyMs !== null ? `${(r.latencyMs / 1000).toFixed(1)} s` : "–"}</span>
        <span>{usd(r.costMicros / 1_000_000)}</span>
        <span className="truncate" title={`${r.provider} · ${r.model} · prompt ${r.promptVersion}`}>
          {r.model}
        </span>
      </div>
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
      <p className="text-[11px] font-semibold uppercase tracking-wide text-subtle-foreground">{label}</p>
      <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] leading-snug">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}
