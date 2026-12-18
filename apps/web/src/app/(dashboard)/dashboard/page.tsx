"use client";
import { BarChart3, Bot, CalendarCheck, CheckCircle2, Clock, Users, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { useMe } from "@/components/me-context";
import { EmptyState, PageHeader, Skeleton } from "@/components/page";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { duration, usd } from "@/lib/format";
import { useApi } from "@/lib/hooks";
import type { Analytics } from "@/lib/types";
import { cn } from "@/lib/utils";

const HANDOFF_REASON: Record<string, string> = {
  requested_human: "Lead asked for a person",
  anger: "Upset lead",
  legal: "Legal question",
  medical: "Medical question",
  low_confidence: "AI unsure",
  unanswerable: "AI couldn't answer",
  budget: "AI budget used up",
  error: "Error",
  staff_takeover: "Staff took over",
};

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "–");

export default function OverviewPage() {
  const { me } = useMe();
  const [days, setDays] = useState("30");
  const { data, error } = useApi<Analytics>(`/v1/analytics?days=${days}`);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title="Analytics"
        icon={BarChart3}
        description={`How fast leads hear back and where they end up. Times in ${me.organization.timezone}; test chats aren't counted.`}
        actions={
          <Select aria-label="Period" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
          </Select>
        }
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!data ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-36 rounded-xl" />
          ))}
          <Skeleton className="h-80 rounded-xl sm:col-span-2 lg:col-span-4" />
        </div>
      ) : data.leads === 0 ? (
        <EmptyState title="No leads in this period" icon={Users}>
          Numbers appear here once leads start coming in.
        </EmptyState>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi
              icon={Users}
              label="New leads"
              value={String(data.leads)}
              sub="People who contacted you in this period"
            />
            <Kpi
              icon={Clock}
              label="Median first reply"
              value={duration(data.firstResponse.medianSeconds)}
              sub={
                data.firstResponse.within60sPct !== null
                  ? `${Math.round(data.firstResponse.within60sPct)}% answered within 60 s · slowest 10% ${duration(data.firstResponse.p90Seconds)}`
                  : undefined
              }
              good={
                data.firstResponse.medianSeconds !== null && data.firstResponse.medianSeconds <= 60
                  ? "Under a minute"
                  : undefined
              }
            />
            <Kpi
              icon={CalendarCheck}
              label="Booked"
              value={String(data.funnel.booked)}
              sub={`${pct(data.funnel.booked, data.funnel.leads)} of leads booked a call`}
              tone="success"
            />
            <Kpi
              icon={Bot}
              label="AI cost"
              value={usd(data.ai.costUsd)}
              sub={`${data.ai.runs} AI replies · ${usd(data.ai.monthSpentUsd)} of ${usd(data.ai.monthBudgetUsd)} monthly budget`}
              tone="violet"
            />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Leads per day</CardTitle>
              <CardDescription>The darker part of each bar is leads who booked a call.</CardDescription>
            </CardHeader>
            <CardContent>
              <DailyChart daily={data.daily} />
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle>Funnel</CardTitle>
                <CardDescription>How far leads got with the AI.</CardDescription>
              </CardHeader>
              <CardContent>
                <Funnel f={data.funnel} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Handed to staff</CardTitle>
                <CardDescription>Why the AI asked a person to step in.</CardDescription>
              </CardHeader>
              <CardContent>
                {data.handoffs.length === 0 ? (
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <CheckCircle2 className="size-4 text-success" aria-hidden />
                    None. The AI handled everything.
                  </p>
                ) : (
                  <Bars
                    rows={data.handoffs.map((h) => ({
                      label: HANDOFF_REASON[h.reason] ?? h.reason,
                      value: h.count,
                    }))}
                    tone="bg-warning"
                  />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Lead sources</CardTitle>
                <CardDescription>Where new leads came from.</CardDescription>
              </CardHeader>
              <CardContent>
                <Bars
                  rows={data.bySource.map((s) => ({ label: s.source, value: s.leads }))}
                  tone="bg-primary"
                />
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

const KPI_TONE = {
  primary: "bg-primary-soft text-primary",
  success: "bg-success-soft text-success",
  violet: "bg-violet-50 text-violet-700",
} as const;

function Kpi({
  icon: Icon,
  label,
  value,
  sub,
  good,
  tone = "primary",
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  sub?: string;
  good?: string;
  tone?: keyof typeof KPI_TONE;
}) {
  return (
    <Card>
      <CardContent className="flex h-full flex-col gap-3 pt-5 sm:pt-6">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium text-muted-foreground">{label}</p>
          <span
            aria-hidden
            className={cn("flex size-9 items-center justify-center rounded-lg", KPI_TONE[tone])}
          >
            <Icon className="size-[18px]" />
          </span>
        </div>
        <div className="flex flex-wrap items-baseline gap-2">
          <p className="text-3xl font-bold tabular-nums tracking-tight">{value}</p>
          {good && (
            <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-xs font-semibold text-success-soft-foreground">
              <CheckCircle2 className="size-3" aria-hidden />
              {good}
            </span>
          )}
        </div>
        {sub && <p className="text-xs leading-relaxed text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  );
}

function Funnel({ f }: { f: Analytics["funnel"] }) {
  const rows = [
    { label: "Leads", value: f.leads },
    { label: "Replied to the AI", value: f.replied },
    { label: "Qualified", value: f.qualified },
    { label: "Booked", value: f.booked },
  ];
  return (
    <ol className="flex flex-col gap-3">
      {rows.map((r, i) => (
        <li key={r.label} className="flex flex-col gap-1">
          <div className="flex justify-between text-sm">
            <span className="font-medium">{r.label}</span>
            <span className="font-semibold tabular-nums">
              {r.value}
              {i > 0 && <span className="ml-1 text-xs text-muted-foreground">({pct(r.value, f.leads)})</span>}
            </span>
          </div>
          <div className="h-2.5 rounded-full bg-muted" aria-hidden>
            <div
              className={cn(
                "h-2.5 rounded-full transition-[width] duration-500",
                i === 3 ? "bg-success" : "bg-primary",
              )}
              style={{ width: f.leads ? `${(r.value / f.leads) * 100}%` : 0 }}
            />
          </div>
        </li>
      ))}
    </ol>
  );
}

function Bars({ rows, tone }: { rows: Array<{ label: string; value: number }>; tone: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((r) => (
        <li key={r.label} className="flex flex-col gap-1">
          <div className="flex justify-between gap-2 text-sm">
            <span className="truncate font-medium">{r.label}</span>
            <span className="font-semibold tabular-nums">{r.value}</span>
          </div>
          <div className="h-2.5 rounded-full bg-muted" aria-hidden>
            <div className={`h-2.5 rounded-full ${tone}`} style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Columns for leads per day with the booked share overlaid. A table follows for screen readers. */
function DailyChart({ daily }: { daily: Analytics["daily"] }) {
  const max = Math.max(1, ...daily.map((d) => d.leads));
  const label = (day: string) =>
    new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const every = Math.ceil(daily.length / 8);
  return (
    <figure>
      <div className="relative h-56" aria-hidden>
        <div className="absolute inset-0 flex flex-col justify-between">
          {[max, Math.round(max / 2), 0].map((v, i) => (
            <div key={i} className="flex items-center gap-2">
              <span className="w-6 text-right text-[11px] tabular-nums text-subtle-foreground">{v}</span>
              <span className="h-px flex-1 border-t border-dashed border-border" />
            </div>
          ))}
        </div>
        <div className="absolute inset-y-0 left-8 right-0 flex items-end gap-1 pb-[7px] pt-[7px]">
          {daily.map((d) => (
            <div key={d.day} className="group relative flex h-full flex-1 flex-col justify-end">
              <div
                className="relative w-full rounded-t-[3px] bg-primary/20 transition-colors group-hover:bg-primary/30"
                style={{ height: `${(d.leads / max) * 100}%` }}
              >
                <div
                  className="absolute bottom-0 w-full rounded-t-[3px] bg-primary"
                  style={{ height: d.leads ? `${(d.booked / d.leads) * 100}%` : 0 }}
                />
              </div>
              <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-md bg-foreground px-2 py-1 text-[11px] text-background group-hover:block">
                <span className="font-semibold">{label(d.day)}</span> · {d.leads} leads · {d.booked} booked
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="ml-8 mt-2 flex gap-1 text-[11px] text-subtle-foreground" aria-hidden>
        {daily.map((d, i) => (
          <span key={d.day} className="flex-1 overflow-visible whitespace-nowrap">
            {i % every === 0 ? label(d.day) : ""}
          </span>
        ))}
      </div>
      <figcaption className="mt-4 flex gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary/20" aria-hidden /> Leads
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary" aria-hidden /> Booked
        </span>
      </figcaption>
      <table className="sr-only">
        <caption>Leads and bookings per day</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Leads</th>
            <th scope="col">Booked</th>
          </tr>
        </thead>
        <tbody>
          {daily.map((d) => (
            <tr key={d.day}>
              <td>{label(d.day)}</td>
              <td>{d.leads}</td>
              <td>{d.booked}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
