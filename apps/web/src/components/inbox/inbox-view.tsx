"use client";
import { ArrowLeft, MessagesSquare, PanelRightClose, PanelRightOpen } from "lucide-react";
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
    <div className="-mx-4 -my-6 flex h-[calc(100dvh-3.5rem)] sm:-mx-6 lg:-mx-8 lg:-my-8 lg:h-dvh">
      <section
        aria-label="Conversation list"
        className={cn(
          "flex w-full shrink-0 flex-col border-r border-border bg-background md:w-80 2xl:w-96",
          selectedId && "hidden md:block",
        )}
      >
        <div className="flex items-center justify-between px-4 pb-3 pt-4">
          <h1 className="text-xl font-bold tracking-tight">Inbox</h1>
          <span
            className={cn(
              "flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold",
              live ? "bg-success-soft text-success-soft-foreground" : "bg-muted text-muted-foreground",
            )}
            role="status"
          >
            <span aria-hidden className="relative flex size-2">
              {live && (
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" />
              )}
              <span
                className={cn("relative size-2 rounded-full", live ? "bg-success" : "bg-border-strong")}
              />
            </span>
            {live ? "Live" : "Reconnecting…"}
          </span>
        </div>
        <div className="min-h-0 flex-1">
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
          "min-w-0 flex-1 bg-canvas",
          !selectedId && "hidden md:flex md:items-center md:justify-center",
        )}
      >
        {!selectedId ? (
          <EmptyState title="Pick a conversation" icon={MessagesSquare} className="border-0 bg-transparent">
            Choose someone on the left to read the chat and see why the AI replied the way it did. New
            messages appear as they arrive.
          </EmptyState>
        ) : thread.error ? (
          <p role="alert" className="p-6 text-sm text-destructive">
            {thread.error}
          </p>
        ) : !thread.data ? (
          <p className="p-6 text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="flex h-full flex-col">
            <div className="flex items-center justify-between border-b border-border bg-background px-2 py-1.5 md:hidden xl:flex">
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
                {showReasoning ? "Hide AI reasoning" : "Show AI reasoning"}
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
          className="hidden w-[360px] shrink-0 2xl:w-[400px] border-l border-border bg-background xl:block"
        >
          <ReasoningPanel runs={runs.data?.items} loading={runs.loading} />
        </aside>
      )}
    </div>
  );
}
