"use client";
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
  { id: "business", label: "Business & AI" },
  { id: "questions", label: "Qualification" },
  { id: "booking", label: "Booking" },
  { id: "follow-ups", label: "Follow-ups" },
  { id: "knowledge", label: "Knowledge" },
  { id: "integrations", label: "Integrations" },
  { id: "workspace", label: "Workspace" },
  { id: "test", label: "Test chat" },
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
        description="How your AI assistant talks, qualifies, books and follows up."
      />
      <div className="flex flex-col gap-6 md:flex-row">
        <nav aria-label="Settings sections" className="md:w-48 md:shrink-0">
          <ul className="flex gap-1 overflow-x-auto md:flex-col">
            {TABS.map((t) => (
              <li key={t.id}>
                <Link
                  href={`/settings/${t.id}`}
                  aria-current={t.id === tab ? "page" : undefined}
                  className={cn(
                    "block whitespace-nowrap rounded-md px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                    t.id === tab
                      ? "bg-background font-medium text-foreground shadow-sm"
                      : "text-muted-foreground hover:bg-background/60",
                  )}
                >
                  {t.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <section aria-labelledby="section-title" className="min-w-0 flex-1">
          <h2 id="section-title" className="mb-4 text-lg font-semibold">
            {current.label}
          </h2>
          {!writable && tab !== "test" && (
            <p className="mb-4 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
              You can view settings; an owner or admin can change them.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {!data ? (
            <Skeleton className="h-96 w-full" />
          ) : (
            <div className="rounded-lg border border-border bg-background p-5">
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
