"use client";
import {
  BookOpen,
  Building2,
  CalendarDays,
  ListChecks,
  MessageSquareText,
  Plug,
  Repeat,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { use } from "react";
import { can, useMe } from "@/components/me-context";
import { PageHeader, Skeleton } from "@/components/page";
import { SandboxChat } from "@/components/sandbox-chat";
import { BookingForm, DEFAULT_RULE } from "@/components/settings/booking-form";
import { BusinessForm, DEFAULT_AGENT } from "@/components/settings/business-form";
import { FollowUpsForm } from "@/components/settings/follow-ups-form";
import { IntegrationsPanel } from "@/components/settings/integrations-panel";
import { KnowledgeEditor } from "@/components/settings/knowledge-editor";
import { QuestionsForm } from "@/components/settings/questions-form";
import { WorkspaceForm } from "@/components/settings/workspace-form";
import { useApi } from "@/lib/hooks";
import type { Settings } from "@/lib/types";
import { cn } from "@/lib/utils";

const TABS = [
  {
    id: "business",
    label: "Business & AI",
    icon: Building2,
    blurb: "Your business details and how the AI introduces itself and sounds.",
  },
  {
    id: "questions",
    label: "Qualification",
    icon: ListChecks,
    blurb: "The questions the AI asks, and which answers rule a lead out.",
  },
  {
    id: "booking",
    label: "Booking",
    icon: CalendarDays,
    blurb: "When leads can book a call, how long it lasts, and how much notice you need.",
  },
  {
    id: "follow-ups",
    label: "Follow-ups",
    icon: Repeat,
    blurb: "Gentle nudges to leads who go quiet, and reminders before calls.",
  },
  {
    id: "knowledge",
    label: "Knowledge",
    icon: BookOpen,
    blurb: "Facts the AI may share: hours, prices, service areas. It won't make things up.",
  },
  {
    id: "integrations",
    label: "Integrations",
    icon: Plug,
    blurb: "Connect your calendar, CRM and lead sources.",
  },
  {
    id: "workspace",
    label: "Workspace",
    icon: SlidersHorizontal,
    blurb: "Time zone, AI budget, your team and data requests.",
  },
  {
    id: "test",
    label: "Test chat",
    icon: MessageSquareText,
    blurb: "Chat with your AI as if you were a lead. Test chats don't count in analytics.",
  },
] as const;

export default function SettingsPage({ params }: { params: Promise<{ tab: string }> }) {
  const { tab } = use(params);
  const { me, reloadMe } = useMe();
  const { data, error, reload } = useApi<Settings>("/v1/settings");
  const current = TABS.find((t) => t.id === tab);
  if (!current) notFound();
  const writable = can(me.role, "write_settings");

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader
        title="Settings"
        icon={SettingsIcon}
        description="How your AI assistant talks, qualifies, books and follows up."
      />
      <div className="flex flex-col gap-6 md:flex-row">
        <nav aria-label="Settings sections" className="md:w-56 md:shrink-0">
          <ul className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 md:mx-0 md:flex-col md:px-0">
            {TABS.map((t) => (
              <li key={t.id}>
                <Link
                  href={`/settings/${t.id}`}
                  aria-current={t.id === tab ? "page" : undefined}
                  className={cn(
                    "flex h-10 items-center gap-2.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    t.id === tab
                      ? "bg-background text-foreground ring-1 ring-border"
                      : "text-muted-foreground hover:bg-background/70 hover:text-foreground",
                  )}
                >
                  <t.icon
                    className={cn("size-4", t.id === tab ? "text-primary" : "text-subtle-foreground")}
                    aria-hidden
                  />
                  {t.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <section aria-labelledby="section-title" className="min-w-0 flex-1">
          <div className="mb-4">
            <h2 id="section-title" className="text-lg font-bold tracking-tight">
              {current.label}
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">{current.blurb}</p>
          </div>
          {!writable && tab !== "test" && (
            <p className="mb-4 rounded-lg bg-warning-soft px-3 py-2 text-sm text-warning-soft-foreground">
              You can view settings; an owner or admin can change them.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {!data ? (
            <Skeleton className="h-96 w-full rounded-xl" />
          ) : (
            <div className="rounded-xl border border-border bg-background p-5 sm:p-6">
              {tab === "business" && (
                <BusinessForm
                  initial={data.agent ?? DEFAULT_AGENT(data.organization.name, me.user.email)}
                  onSaved={() => void reload()}
                />
              )}
              {tab === "questions" && (
                <QuestionsForm initial={data.questions} onSaved={() => void reload()} />
              )}
              {tab === "booking" && (
                <BookingForm
                  initial={data.bookingRule ?? DEFAULT_RULE}
                  timezone={data.organization.timezone}
                  onSaved={() => void reload()}
                />
              )}
              {tab === "follow-ups" && <FollowUpsForm initial={data.followUps} />}
              {tab === "knowledge" && <KnowledgeEditor initial={data.knowledge} />}
              {tab === "integrations" && <IntegrationsPanel />}
              {tab === "workspace" && (
                <WorkspaceForm
                  settings={data}
                  canWrite={writable}
                  onSaved={() => {
                    void reload();
                    void reloadMe();
                  }}
                />
              )}
              {tab === "test" && <SandboxChat />}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
