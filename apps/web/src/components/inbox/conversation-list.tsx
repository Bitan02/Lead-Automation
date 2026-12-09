"use client";
import { Search } from "lucide-react";
import Link from "next/link";
import { StageBadge } from "@/components/stage-badge";
import { Skeleton } from "@/components/page";
import { Input } from "@/components/ui/input";
import { ago, leadName } from "@/lib/format";
import type { Conversation } from "@/lib/types";
import { cn } from "@/lib/utils";

export type InboxFilter = "all" | "human" | "ai";

const FILTERS: Array<{ id: InboxFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "human", label: "Needs a person" },
  { id: "ai", label: "AI handling" },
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
      <div className="flex flex-col gap-3 border-b border-border p-3">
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
        <div role="tablist" aria-label="Filter conversations" className="flex gap-1">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => onFilter(f.id)}
              className={cn(
                "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                filter === f.id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted",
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
              <li key={i} className="border-b border-border p-3">
                <Skeleton className="mb-2 h-4 w-32" />
                <Skeleton className="h-3 w-20" />
              </li>
            ))
          : null}
        {items?.length === 0 && (
          <li className="p-6 text-center text-sm text-muted-foreground">No conversations here yet.</li>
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
                  "flex flex-col gap-1.5 border-b border-border px-3 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50",
                  c.id === selectedId ? "bg-primary/5" : "hover:bg-muted/60",
                  needsPerson && "border-l-2 border-l-amber-500",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={cn("truncate text-sm", unanswered ? "font-semibold" : "font-medium")}>
                    {leadName(c.lead)}
                  </span>
                  <time dateTime={c.updatedAt} className="shrink-0 text-xs text-muted-foreground">
                    {ago(c.updatedAt)}
                  </time>
                </div>
                <div className="flex items-center gap-2">
                  <StageBadge stage={c.state} />
                  <span className="text-xs uppercase text-muted-foreground">{c.channel}</span>
                  {needsPerson && <span className="text-xs font-medium text-amber-700">Staff</span>}
                  {unanswered && <span className="sr-only">Unanswered</span>}
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
