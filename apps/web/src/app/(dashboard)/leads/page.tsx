"use client";
import { Search } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { EmptyState, PageHeader, Skeleton } from "@/components/page";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { api, errorMessage } from "@/lib/api";
import { ago, leadName, STAGE_LABEL } from "@/lib/format";
import type { Lead, Page, Stage } from "@/lib/types";

const STAGES = Object.keys(STAGE_LABEL) as Stage[];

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
      <PageHeader title="Leads" description="Everyone who has contacted you, newest first." />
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
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {items?.length === 0 ? (
        <EmptyState title={q || stage ? "No leads match" : "No leads yet"}>
          {q || stage
            ? "Try another search or stage."
            : "Leads appear here as soon as they message you or fill in your form."}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-background">
          <table className="w-full text-sm">
            <caption className="sr-only">Leads</caption>
            <thead className="border-b border-border bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Lead
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Stage
                </th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium md:table-cell">
                  What we know
                </th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">
                  Source
                </th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">
                  Added
                </th>
              </tr>
            </thead>
            <tbody>
              {!items &&
                Array.from({ length: 8 }, (_, i) => (
                  <tr key={i} className="border-b border-border last:border-0">
                    <td className="px-4 py-3" colSpan={5}>
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))}
              {items?.map((l) => (
                <tr
                  key={l.id}
                  className="border-b border-border transition-colors last:border-0 hover:bg-muted/40"
                >
                  <td className="px-4 py-3">
                    <Link
                      href={`/leads/${l.id}`}
                      className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                    >
                      {leadName(l)}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {[l.phone, l.email].filter(Boolean).join(" · ")}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      <StageBadge stage={l.stage} />
                      {l.optedOut && l.stage !== "OPTED_OUT" && <Badge tone="red">Opted out</Badge>}
                    </div>
                  </td>
                  <td className="hidden max-w-xs px-4 py-3 md:table-cell">
                    <p className="truncate text-xs text-muted-foreground">
                      {Object.entries(l.fields)
                        .filter(([k]) => !k.startsWith("sandbox"))
                        .slice(0, 4)
                        .map(([k, v]) => `${k.replace(/_/g, " ")}: ${String(v)}`)
                        .join(" · ") || "–"}
                    </p>
                  </td>
                  <td className="hidden px-4 py-3 text-muted-foreground sm:table-cell">
                    {l.sourceName ?? "Direct message"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right text-muted-foreground">
                    <time dateTime={l.createdAt}>{ago(l.createdAt)}</time>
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
