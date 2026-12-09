"use client";
import { ArrowLeft, Calendar, Download, MessageSquare, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState } from "react";
import { can, useMe } from "@/components/me-context";
import { PageHeader, Skeleton } from "@/components/page";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage, send } from "@/lib/api";
import { ago, dateTime, leadName } from "@/lib/format";
import { useApi } from "@/lib/hooks";
import type { LeadDetail } from "@/lib/types";

const APPT_TONE = {
  confirmed: "green",
  pending: "amber",
  cancelled: "neutral",
  rescheduled: "neutral",
  completed: "blue",
  no_show: "red",
} as const;

export default function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: lead, error } = useApi<LeadDetail>(`/v1/leads/${id}`);

  if (error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  if (!lead) return <Skeleton className="h-64 w-full max-w-4xl" />;
  const fields = Object.entries(lead.fields).filter(([k]) => !k.startsWith("sandbox"));

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5">
      <Button asChild variant="ghost" size="sm" className="self-start">
        <Link href="/leads">
          <ArrowLeft className="size-4" aria-hidden /> Leads
        </Link>
      </Button>
      <PageHeader
        actions={<PrivacyActions id={lead.id} name={leadName(lead)} />}
        title={leadName(lead)}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <StageBadge stage={lead.stage} />
            {lead.optedOut && <Badge tone="red">Opted out</Badge>}
            <span>
              Added {ago(lead.createdAt)} from {lead.sourceName ?? "a direct message"}
            </span>
          </span>
        }
      />
      <div className="grid gap-5 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Contact</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">Phone</dt>
              <dd>{lead.phone ?? "–"}</dd>
              <dt className="text-muted-foreground">Email</dt>
              <dd className="break-all">{lead.email ?? "–"}</dd>
              <dt className="text-muted-foreground">Time zone</dt>
              <dd>{lead.timezone ?? "Not known yet"}</dd>
              <dt className="text-muted-foreground">CRM</dt>
              <dd>{lead.crmContactId ? `Synced (contact ${lead.crmContactId})` : "Not synced"}</dd>
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Answers</CardTitle>
          </CardHeader>
          <CardContent>
            {fields.length === 0 ? (
              <p className="text-sm text-muted-foreground">The AI hasn&apos;t learned anything yet.</p>
            ) : (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                {fields.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="capitalize text-muted-foreground">{k.replace(/_/g, " ")}</dt>
                    <dd>{String(v)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Conversations</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col gap-2">
              {lead.conversations.map((c) => (
                <li key={c.id}>
                  <Link
                    href={`/inbox/${c.id}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted"
                  >
                    <span className="flex items-center gap-2">
                      <MessageSquare className="size-4 text-muted-foreground" aria-hidden />
                      {c.channel.toUpperCase()}
                      <StageBadge stage={c.state} />
                    </span>
                    <span className="text-xs text-muted-foreground">{ago(c.updatedAt)}</span>
                  </Link>
                </li>
              ))}
              {lead.conversations.length === 0 && <li className="text-sm text-muted-foreground">None.</li>}
            </ul>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Appointments</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col gap-2">
              {lead.appointments.map((a) => (
                <li
                  key={a.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm"
                >
                  <span className="flex items-center gap-2">
                    <Calendar className="size-4 text-muted-foreground" aria-hidden />
                    <span>
                      {a.meetingType}
                      <span className="block text-xs text-muted-foreground">{dateTime(a.startsAt)}</span>
                    </span>
                  </span>
                  <Badge tone={APPT_TONE[a.status as keyof typeof APPT_TONE] ?? "neutral"}>
                    {a.status.replace("_", " ")}
                  </Badge>
                </li>
              ))}
              {lead.appointments.length === 0 && (
                <li className="text-sm text-muted-foreground">None booked.</li>
              )}
            </ul>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

/** Data-subject requests: download everything we hold, or erase it (owners and admins). */
function PrivacyActions({ id, name }: { id: string; name: string }) {
  const { me } = useMe();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!can(me.role, "admin")) return null;
  const erase = async () => {
    const typed = window.prompt(
      `Erase ${name}? This permanently deletes the lead, their messages, appointments and AI history here. ` +
        `It can't be undone, and it doesn't delete copies in your CRM, calendar or messaging provider.

Type ERASE to confirm.`,
    );
    if (typed !== "ERASE") return;
    setBusy(true);
    setError(null);
    try {
      await send("DELETE", `/v1/leads/${id}`);
      router.replace("/leads");
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-2">
        <Button asChild variant="outline" size="sm">
          <a href={`/v1/leads/${id}/export`} download>
            <Download className="size-4" aria-hidden /> Export data
          </a>
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={erase} className="text-destructive">
          <Trash2 className="size-4" aria-hidden /> {busy ? "Erasing…" : "Erase lead"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
