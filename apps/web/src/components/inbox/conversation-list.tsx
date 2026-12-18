"use client";
import { Hand, Inbox, Search } from "lucide-react";
import Link from "next/link";
import { ChannelTag } from "@/components/channel";
import { StageBadge } from "@/components/stage-badge";
import { Avatar } from "@/components/ui/avatar";
import { Skeleton } from "@/components/page";
import { Input } from "@/components/ui/input";
import { ago, leadName } from "@/lib/format";
import type { Conversation } from "@/lib/types";
import { cn } from "@/lib/utils";

export type InboxFilter = "all" | "human" | "ai";

const FILTERS: Array<{ id: InboxFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "human", label: "Needs you" },
  { id: "ai", label: "With AI" },
];

export function ConversationList({
  items,
  loading,
  selectedId,
  filter,
  onFilter,
  query,
  onQuery,
}: {
  items: Conversation[] | undefined;
  loading: boolean;
  selectedId?: string;
  filter: InboxFilter;
  onFilter: (f: InboxFilter) => void;
  query: string;
  onQuery: (q: string) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-3 border-b border-border px-4 pb-3">
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Search conversations by name, phone or email"
            placeholder="Search name, phone, email"
            className="pl-9"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
        </div>
        <div
          role="tablist"
          aria-label="Filter conversations"
          className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1"
        >
          {FILTERS.map((f) => (
            <button
              key={f.id}
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => onFilter(f.id)}
              className={cn(
                "h-8 cursor-pointer truncate rounded-md px-2 text-xs font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                filter === f.id
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto" aria-label="Conversations" aria-busy={loading}>
        {loading && !items
          ? Array.from({ length: 6 }, (_, i) => (
              <li key={i} className="flex gap-3 border-b border-border px-4 py-3">
                <Skeleton className="size-9 rounded-full" />
                <div className="flex-1">
                  <Skeleton className="mb-2 h-4 w-32" />
                  <Skeleton className="h-3 w-20" />
                </div>
              </li>
            ))
          : null}
        {items?.length === 0 && (
          <li className="flex flex-col items-center gap-2 px-6 py-12 text-center text-sm text-muted-foreground">
            <Inbox className="size-8 text-subtle-foreground" aria-hidden />
            No conversations here yet.
          </li>
        )}
        {items?.map((c) => {
          const needsPerson = c.control === "human";
          const unanswered = c.lastInboundAt && (!c.lastOutboundAt || c.lastInboundAt > c.lastOutboundAt);
          return (
            <li key={c.id}>
              <Link
                href={`/inbox/${c.id}`}
                aria-current={c.id === selectedId ? "true" : undefined}
                className={cn(
                  "relative flex gap-3 border-b border-border px-4 py-3 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
                  c.id === selectedId ? "bg-primary-soft" : "hover:bg-muted/70",
                )}
              >
                {needsPerson && (
                  <span aria-hidden className="absolute inset-y-2 left-0 w-1 rounded-r-full bg-warning" />
                )}
                <Avatar name={leadName(c.lead)} />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className={cn("truncate text-sm", unanswered ? "font-bold" : "font-medium")}>
                      {leadName(c.lead)}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {unanswered && (
                        <span aria-hidden className="size-2 rounded-full bg-primary" title="Unanswered" />
                      )}
                      <time dateTime={c.updatedAt} className="text-xs text-subtle-foreground">
                        {ago(c.updatedAt)}
                      </time>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <StageBadge stage={c.state} />
                    <ChannelTag channel={c.channel} />
                    {needsPerson && (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-warning-soft-foreground">
                        <Hand className="size-3" aria-hidden />
                        Staff
                      </span>
                    )}
                    {unanswered && <span className="sr-only">Unanswered</span>}
                  </div>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
