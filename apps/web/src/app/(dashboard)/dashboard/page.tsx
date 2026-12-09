"use client";
import { Bot, CalendarCheck, Clock, Users } from "lucide-react";
import { useState } from "react";
import { useMe } from "@/components/me-context";
import { EmptyState, PageHeader, Skeleton } from "@/components/page";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { duration, usd } from "@/lib/format";
import { useApi } from "@/lib/hooks";
import type { Analytics } from "@/lib/types";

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
            <Skeleton key={i} className="h-28" />
          ))}
          <Skeleton className="h-72 sm:col-span-2 lg:col-span-4" />
        </div>
      ) : data.leads === 0 ? (
        <EmptyState title="No leads in this period">
          Numbers appear here once leads start coming in.
        </EmptyState>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi icon={Users} label="New leads" value={String(data.leads)} />
            <Kpi
              icon={Clock}
              label="Median first reply"
              value={duration(data.firstResponse.medianSeconds)}
              sub={
                data.firstResponse.within60sPct !== null
                  ? `${Math.round(data.firstResponse.within60sPct)}% within 60 s · p90 ${duration(data.firstResponse.p90Seconds)}`
                  : undefined
              }
            />
            <Kpi
              icon={CalendarCheck}
              label="Booked"
              value={String(data.funnel.booked)}
              sub={`${pct(data.funnel.booked, data.funnel.leads)} of leads`}
            />
            <Kpi
              icon={Bot}
              label="AI cost"
              value={usd(data.ai.costUsd)}
              sub={`${data.ai.runs} turns · ${usd(data.ai.monthSpentUsd)} of ${usd(data.ai.monthBudgetUsd)} this month`}
            />
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Leads per day</CardTitle>
            </CardHeader>
            <CardContent>
              <DailyChart daily={data.daily} />
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Funnel</CardTitle>
              </CardHeader>
              <CardContent>
                <Funnel f={data.funnel} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Handed to staff</CardTitle>
              </CardHeader>
              <CardContent>
                {data.handoffs.length === 0 ? (
                  <p className="text-sm text-muted-foreground">None. The AI handled everything.</p>
                ) : (
                  <Bars
                    rows={data.handoffs.map((h) => ({
                      label: HANDOFF_REASON[h.reason] ?? h.reason,
                      value: h.count,
                    }))}
                    tone="bg-amber-500"
                  />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Lead sources</CardTitle>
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

function Kpi({
  icon: Icon,
  label,
  value,
  sub,
}: {
  icon: typeof Users;
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-1 pt-6">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Icon className="size-4" aria-hidden /> {label}
        </p>
        <p className="text-3xl font-semibold tabular-nums tracking-tight">{value}</p>
        {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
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
            <span>{r.label}</span>
            <span className="tabular-nums">
              {r.value}
              {i > 0 && <span className="ml-1 text-xs text-muted-foreground">({pct(r.value, f.leads)})</span>}
            </span>
          </div>
          <div className="h-2 rounded-full bg-muted" aria-hidden>
            <div
              className="h-2 rounded-full bg-primary"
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
            <span className="truncate">{r.label}</span>
            <span className="tabular-nums">{r.value}</span>
          </div>
          <div className="h-2 rounded-full bg-muted" aria-hidden>
            <div className={`h-2 rounded-full ${tone}`} style={{ width: `${(r.value / max) * 100}%` }} />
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
      <div className="flex h-48 items-end gap-[2px]" aria-hidden>
        {daily.map((d) => (
          <div
            key={d.day}
            className="group relative flex h-full flex-1 flex-col justify-end"
            title={`${label(d.day)}: ${d.leads} leads, ${d.booked} booked`}
          >
            <div
              className="relative w-full rounded-t-sm bg-primary/25"
              style={{ height: `${(d.leads / max) * 100}%` }}
            >
              <div
                className="absolute bottom-0 w-full rounded-t-sm bg-primary"
                style={{ height: d.leads ? `${(d.booked / d.leads) * 100}%` : 0 }}
              />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-[2px] text-[11px] text-muted-foreground" aria-hidden>
        {daily.map((d, i) => (
          <span key={d.day} className="flex-1 overflow-visible whitespace-nowrap">
            {i % every === 0 ? label(d.day) : ""}
          </span>
        ))}
      </div>
      <figcaption className="mt-3 flex gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary/25" aria-hidden /> Leads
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
