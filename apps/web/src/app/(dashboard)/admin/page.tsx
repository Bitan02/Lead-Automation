"use client";
import { ExternalLink, RotateCw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { can, useMe } from "@/components/me-context";
import { EmptyState, PageHeader, Skeleton } from "@/components/page";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { errorMessage, send } from "@/lib/api";
import { ago, dateTime, usd } from "@/lib/format";
import { useApi } from "@/lib/hooks";
import { cn } from "@/lib/utils";

interface DeadLetter {
  queue: string;
  jobId: string;
  name: string;
  data: Record<string, unknown>;
  failedReason: string;
  attemptsMade: number;
  failedAt: string | null;
}
interface WebhookEvent {
  id: string;
  provider: string;
  eventType: string | null;
  status: "received" | "processed" | "failed" | "ignored";
  error: string | null;
  receivedAt: string;
  processedAt: string | null;
}
interface RunRow {
  id: string;
  conversationId: string;
  leadName: string | null;
  leadPhone: string | null;
  sandbox: boolean;
  trigger: string;
  model: string;
  outcome: string | null;
  latencyMs: number | null;
  costMicros: number;
  error: string | null;
  traceId: string | null;
  createdAt: string;
}

const TABS = [
  { id: "runs", label: "AI turns" },
  { id: "dead", label: "Failed jobs" },
  { id: "webhooks", label: "Webhook log" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const TRACE_URL = process.env.NEXT_PUBLIC_TRACE_URL;
const STATUS_TONE: Record<WebhookEvent["status"], BadgeTone> = {
  received: "blue",
  processed: "green",
  failed: "red",
  ignored: "neutral",
};
const OUTCOME_TONE: Record<string, BadgeTone> = {
  replied: "green",
  handoff: "amber",
  guardrail_blocked: "red",
  error: "red",
  skipped: "neutral",
  opted_out: "neutral",
};

export default function AdminPage() {
  const { me } = useMe();
  const [tab, setTab] = useState<Tab>("runs");
  if (!can(me.role, "admin"))
    return <EmptyState title="Admins only">Ask an owner or admin for access.</EmptyState>;
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <PageHeader
        title="Admin"
        description="Troubleshooting: what the AI did, jobs that failed, and webhooks we received."
      />
      <div role="tablist" aria-label="Admin views" className="flex gap-1 border-b border-border">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            onClick={() => setTab(t.id)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
              tab === t.id
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "runs" && <Runs />}
        {tab === "dead" && <DeadLetters />}
        {tab === "webhooks" && <Webhooks />}
      </div>
    </div>
  );
}

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border bg-background">
      <table className="w-full text-sm">
        <thead className="border-b border-border bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="whitespace-nowrap px-4 py-2.5 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr]:border-b [&>tr]:border-border [&>tr:last-child]:border-0">{children}</tbody>
      </table>
    </div>
  );
}

function Runs() {
  const [outcome, setOutcome] = useState("");
  const { data, error } = useApi<{ items: RunRow[] }>(
    `/v1/admin/agent-runs?limit=100${outcome ? `&outcome=${outcome}` : ""}`,
  );
  return (
    <div className="flex flex-col gap-3">
      <Select
        aria-label="Filter by outcome"
        className="self-start"
        value={outcome}
        onChange={(e) => setOutcome(e.target.value)}
      >
        <option value="">All outcomes</option>
        {Object.keys(OUTCOME_TONE).map((o) => (
          <option key={o} value={o}>
            {o.replace("_", " ")}
          </option>
        ))}
      </Select>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!data ? (
        <Skeleton className="h-64" />
      ) : data.items.length === 0 ? (
        <EmptyState title="No AI turns yet" />
      ) : (
        <Table head={["When", "Lead", "Trigger", "Outcome", "Model", "Time", "Cost", "Trace"]}>
          {data.items.map((r) => (
            <tr key={r.id}>
              <td
                className="whitespace-nowrap px-4 py-2.5 text-muted-foreground"
                title={dateTime(r.createdAt)}
              >
                {ago(r.createdAt)}
              </td>
              <td className="px-4 py-2.5">
                <Link href={`/inbox/${r.conversationId}`} className="hover:underline">
                  {r.leadName ?? r.leadPhone ?? "Unknown lead"}
                </Link>
                {r.sandbox && <Badge className="ml-2">test</Badge>}
              </td>
              <td className="px-4 py-2.5">{r.trigger}</td>
              <td className="px-4 py-2.5">
                <Badge tone={OUTCOME_TONE[r.outcome ?? ""] ?? "neutral"}>{r.outcome ?? "running"}</Badge>
                {r.error && (
                  <p className="mt-1 max-w-xs truncate text-xs text-destructive" title={r.error}>
                    {r.error}
                  </p>
                )}
              </td>
              <td className="px-4 py-2.5 text-muted-foreground">{r.model}</td>
              <td className="whitespace-nowrap px-4 py-2.5 tabular-nums">
                {r.latencyMs !== null ? `${(r.latencyMs / 1000).toFixed(1)} s` : "–"}
              </td>
              <td className="whitespace-nowrap px-4 py-2.5 tabular-nums">{usd(r.costMicros / 1_000_000)}</td>
              <td className="px-4 py-2.5">
                {r.traceId ? (
                  TRACE_URL ? (
                    <a
                      href={TRACE_URL.replace("{traceId}", r.traceId)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      Open <ExternalLink className="size-3" aria-hidden />
                    </a>
                  ) : (
                    <code className="text-xs" title={r.traceId}>
                      {r.traceId.slice(0, 8)}…
                    </code>
                  )
                ) : (
                  "–"
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

function ReplayButton({ path, onDone, label }: { path: string; onDone: () => void; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        aria-label={label}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await send("POST", path);
            onDone();
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <RotateCw className={cn("size-4", busy && "animate-spin motion-reduce:animate-none")} aria-hidden />{" "}
        Retry
      </Button>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function DeadLetters() {
  const { data, error, reload } = useApi<{ items: DeadLetter[] }>("/v1/admin/dead-letters");
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        Jobs that failed after every retry. Retrying is safe: each job runs at most once in effect.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!data ? (
        <Skeleton className="h-40" />
      ) : data.items.length === 0 ? (
        <EmptyState title="No failed jobs">Everything went through.</EmptyState>
      ) : (
        <Table head={["Failed", "Queue", "Job", "Reason", "Attempts", ""]}>
          {data.items.map((d) => (
            <tr key={`${d.queue}:${d.jobId}`}>
              <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                {d.failedAt ? ago(d.failedAt) : "–"}
              </td>
              <td className="px-4 py-2.5">{d.queue}</td>
              <td className="px-4 py-2.5 font-mono text-xs">{d.name}</td>
              <td className="max-w-sm px-4 py-2.5 text-xs text-destructive">{d.failedReason}</td>
              <td className="px-4 py-2.5 tabular-nums">{d.attemptsMade}</td>
              <td className="px-4 py-2.5 text-right">
                <ReplayButton
                  path={`/v1/admin/dead-letters/${d.queue}/${encodeURIComponent(d.jobId)}/replay`}
                  onDone={reload}
                  label={`Retry job ${d.jobId}`}
                />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

function Webhooks() {
  const [status, setStatus] = useState("");
  const { data, error, reload } = useApi<{ items: WebhookEvent[] }>(
    `/v1/admin/webhook-events?limit=100${status ? `&status=${status}` : ""}`,
  );
  return (
    <div className="flex flex-col gap-3">
      <Select
        aria-label="Filter by status"
        className="self-start"
        value={status}
        onChange={(e) => setStatus(e.target.value)}
      >
        <option value="">All statuses</option>
        {Object.keys(STATUS_TONE).map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </Select>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!data ? (
        <Skeleton className="h-40" />
      ) : data.items.length === 0 ? (
        <EmptyState title="No webhooks received" />
      ) : (
        <Table head={["Received", "Provider", "Event", "Status", ""]}>
          {data.items.map((w) => (
            <tr key={w.id}>
              <td
                className="whitespace-nowrap px-4 py-2.5 text-muted-foreground"
                title={dateTime(w.receivedAt)}
              >
                {ago(w.receivedAt)}
              </td>
              <td className="px-4 py-2.5">{w.provider}</td>
              <td className="px-4 py-2.5 font-mono text-xs">{w.eventType ?? "–"}</td>
              <td className="px-4 py-2.5">
                <Badge tone={STATUS_TONE[w.status]}>{w.status}</Badge>
                {w.error && (
                  <p className="mt-1 max-w-sm truncate text-xs text-destructive" title={w.error}>
                    {w.error}
                  </p>
                )}
              </td>
              <td className="px-4 py-2.5 text-right">
                {(w.status === "failed" || w.status === "ignored") && (
                  <ReplayButton
                    path={`/v1/admin/webhook-events/${w.id}/replay`}
                    onDone={reload}
                    label={`Process webhook ${w.id} again`}
                  />
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}
