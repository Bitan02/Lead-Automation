"use client";
import { ArrowLeft, PanelRightClose, PanelRightOpen } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ConversationList, type InboxFilter } from "@/components/inbox/conversation-list";
import { ReasoningPanel } from "@/components/inbox/reasoning";
import { Thread } from "@/components/inbox/thread";
import { EmptyState } from "@/components/page";
import { Button } from "@/components/ui/button";
import { useApi, useInboxEvents } from "@/lib/hooks";
import type { AgentRun, Conversation, Message, Page } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Three panes: conversations, the selected thread, and the AI's reasoning. Live via SSE. */
export function InboxView({ selectedId }: { selectedId?: string }) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [showReasoning, setShowReasoning] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const params = new URLSearchParams({ limit: "50" });
  if (filter !== "all") params.set("control", filter);
  if (debounced) params.set("q", debounced);
  const list = useApi<Page<Conversation>>(`/v1/conversations?${params}`);
  const thread = useApi<Conversation & { messages: Message[] }>(
    selectedId ? `/v1/conversations/${selectedId}` : null,
  );
  const runs = useApi<{ items: AgentRun[] }>(selectedId ? `/v1/conversations/${selectedId}/runs` : null);

  // Coalesce bursts of events into one list refresh.
  const listTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const live = useInboxEvents(
    (e) => {
      clearTimeout(listTimer.current);
      listTimer.current = setTimeout(() => void list.reload(), 300);
      if (e.conversationId === selectedId) {
        void thread.reload();
        if (e.kinds.includes("agent_runs")) void runs.reload();
      }
    },
    () => refreshSelected(),
  );

  function refreshSelected() {
    void thread.reload();
    void runs.reload();
    void list.reload();
  }

  return (
    <div className="-mx-4 -my-6 flex h-[calc(100vh-3.5rem)] lg:-mx-8 lg:h-screen">
      <section
        aria-label="Conversation list"
        className={cn(
          "w-full shrink-0 border-r border-border bg-background md:w-80",
          selectedId && "hidden md:block",
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-3">
          <h1 className="text-lg font-semibold">Inbox</h1>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <span
              aria-hidden
              className={cn("size-2 rounded-full", live ? "bg-emerald-500" : "bg-slate-300")}
            />
            {live ? "Live" : "Reconnecting…"}
          </span>
        </div>
        <div className="h-[calc(100%-3.25rem)]">
          <ConversationList
            items={list.data?.items}
            loading={list.loading}
            selectedId={selectedId}
            filter={filter}
            onFilter={setFilter}
            query={query}
            onQuery={setQuery}
          />
        </div>
      </section>

      <section
        aria-label="Conversation"
        className={cn(
          "min-w-0 flex-1 bg-muted/30",
          !selectedId && "hidden md:flex md:items-center md:justify-center",
        )}
      >
        {!selectedId ? (
          <EmptyState title="Pick a conversation">New messages appear here as they arrive.</EmptyState>
        ) : thread.error ? (
          <p role="alert" className="p-6 text-sm text-destructive">
            {thread.error}
          </p>
        ) : !thread.data ? (
          <p className="p-6 text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="flex h-full flex-col">
            <div className="flex items-center justify-between border-b border-border bg-background px-2 py-1">
              <Button asChild variant="ghost" size="sm" className="md:hidden">
                <Link href="/inbox">
                  <ArrowLeft className="size-4" aria-hidden /> All conversations
                </Link>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto hidden xl:inline-flex"
                aria-pressed={showReasoning}
                onClick={() => setShowReasoning((v) => !v)}
              >
                {showReasoning ? (
                  <PanelRightClose className="size-4" aria-hidden />
                ) : (
                  <PanelRightOpen className="size-4" aria-hidden />
                )}
                {showReasoning ? "Hide reasoning" : "Show reasoning"}
              </Button>
            </div>
            <div className="min-h-0 flex-1 bg-background">
              <Thread
                conversation={thread.data}
                messages={thread.data.messages}
                onChanged={refreshSelected}
              />
            </div>
          </div>
        )}
      </section>

      {selectedId && showReasoning && (
        <aside
          aria-label="AI reasoning"
          className="hidden w-96 shrink-0 border-l border-border bg-muted/30 xl:block"
        >
          <ReasoningPanel runs={runs.data?.items} loading={runs.loading} />
        </aside>
      )}
    </div>
  );
}
