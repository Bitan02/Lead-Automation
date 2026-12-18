"use client";
import { ChevronRight, Search, Users } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { EmptyState, PageHeader, Skeleton } from "@/components/page";
import { StageBadge } from "@/components/stage-badge";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { api, errorMessage } from "@/lib/api";
import { ago, fieldLabel, fieldValue, leadName, STAGE_LABEL } from "@/lib/format";
import type { Lead, Page, Stage } from "@/lib/types";
import { cn } from "@/lib/utils";

const STAGES = Object.keys(STAGE_LABEL) as Stage[];
/** The stages people filter by most, as one-click chips. */
const QUICK: Array<{ id: Stage | ""; label: string }> = [
  { id: "", label: "All" },
  { id: "QUALIFYING", label: "Qualifying" },
  { id: "BOOKING", label: "Choosing a time" },
  { id: "BOOKED", label: "Booked" },
  { id: "HANDOFF", label: "Needs a person" },
];

export default function LeadsPage() {
  const [stage, setStage] = useState<Stage | "">("");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Lead[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const url = (before?: string) => {
    const p = new URLSearchParams({ limit: "50" });
    if (stage) p.set("stage", stage);
    if (q) p.set("q", q);
    if (before) p.set("before", before);
    return `/v1/leads?${p}`;
  };

  useEffect(() => {
    let live = true;
    setItems(null);
    api<Page<Lead>>(url())
      .then((r) => {
        if (!live) return;
        setItems(r.items);
        setNext(r.nextBefore);
        setError(null);
      })
      .catch((err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [stage, q]);

  const more = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const r = await api<Page<Lead>>(url(next));
      setItems((cur) => [...(cur ?? []), ...r.items]);
      setNext(r.nextBefore);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <PageHeader
        title="Leads"
        icon={Users}
        description="Everyone who has contacted you, newest first. Open a lead to see their answers and chat."
      />
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-3">
        <div className="flex flex-wrap gap-2">
          <div className="relative min-w-60 flex-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label="Search leads by name, phone or email"
              placeholder="Search name, phone, email"
              className="pl-9"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <Select
            aria-label="Filter by stage"
            value={stage}
            onChange={(e) => setStage(e.target.value as Stage | "")}
          >
            <option value="">All stages</option>
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {STAGE_LABEL[s]}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick stage filters">
          {QUICK.map((s) => (
            <button
              key={s.id || "all"}
              type="button"
              aria-pressed={stage === s.id}
              onClick={() => setStage(s.id)}
              className={cn(
                "h-8 cursor-pointer rounded-full border px-3 text-xs font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                stage === s.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-muted-foreground hover:border-border-strong hover:text-foreground",
              )}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {items?.length === 0 ? (
        <EmptyState title={q || stage ? "No leads match" : "No leads yet"} icon={q || stage ? Search : Users}>
          {q || stage
            ? "Try another search or stage."
            : "Leads appear here as soon as they message you or fill in your form."}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-background">
          <table className="w-full text-sm">
            <caption className="sr-only">Leads</caption>
            <thead className="border-b border-border bg-canvas text-left text-xs font-semibold text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Lead
                </th>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Stage
                </th>
                <th scope="col" className="hidden px-4 py-3 font-semibold md:table-cell">
                  What we know
                </th>
                <th scope="col" className="hidden px-4 py-3 font-semibold sm:table-cell">
                  Source
                </th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">
                  Added
                </th>
              </tr>
            </thead>
            <tbody>
              {!items &&
                Array.from({ length: 8 }, (_, i) => (
                  <tr key={i} className="border-b border-border last:border-0">
                    <td className="px-4 py-3.5" colSpan={5}>
                      <div className="flex items-center gap-3">
                        <Skeleton className="size-9 rounded-full" />
                        <Skeleton className="h-5 flex-1" />
                      </div>
                    </td>
                  </tr>
                ))}
              {items?.map((l) => (
                <tr
                  key={l.id}
                  className="group relative cursor-pointer border-b border-border transition-colors duration-150 last:border-0 hover:bg-canvas"
                >
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <Avatar name={leadName(l)} />
                      <div className="min-w-0">
                        <Link
                          href={`/leads/${l.id}`}
                          className="rounded-sm font-semibold after:absolute after:inset-0 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          {leadName(l)}
                        </Link>
                        <p className="truncate text-xs text-muted-foreground">
                          {[l.phone, l.email].filter(Boolean).join(" · ")}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      <StageBadge stage={l.stage} />
                      {l.optedOut && l.stage !== "OPTED_OUT" && <Badge tone="red">Opted out</Badge>}
                    </div>
                  </td>
                  <td className="hidden max-w-xs px-4 py-3 md:table-cell">
                    {(() => {
                      const known = Object.entries(l.fields)
                        .filter(([k]) => !k.startsWith("sandbox"))
                        .slice(0, 3);
                      return known.length === 0 ? (
                        <span className="text-xs text-subtle-foreground">Nothing yet</span>
                      ) : (
                        <ul className="flex flex-wrap gap-1">
                          {known.map(([k, v]) => (
                            <li
                              key={k}
                              className="max-w-40 truncate rounded-md bg-muted px-1.5 py-0.5 text-xs"
                              title={`${fieldLabel(k)}: ${fieldValue(k, v)}`}
                            >
                              <span className="text-muted-foreground">{fieldLabel(k)}:</span>{" "}
                              <span className="font-medium">{fieldValue(k, v)}</span>
                            </li>
                          ))}
                        </ul>
                      );
                    })()}
                  </td>
                  <td className="hidden px-4 py-3 text-muted-foreground sm:table-cell">
                    {l.sourceName ?? "Direct message"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <time dateTime={l.createdAt}>{ago(l.createdAt)}</time>
                      <ChevronRight
                        className="size-4 text-subtle-foreground transition-transform group-hover:translate-x-0.5"
                        aria-hidden
                      />
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next && (
        <Button variant="outline" className="self-center" onClick={more} disabled={loadingMore}>
          {loadingMore ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}
