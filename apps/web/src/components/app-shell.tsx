"use client";
import {
  BarChart3,
  Inbox,
  LogOut,
  Menu,
  Settings,
  ShieldCheck,
  Sparkles,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Logo, LogoMark } from "@/components/logo";
import { MeContext } from "@/components/me-context";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { useApi } from "@/lib/hooks";
import type { Conversation, Me, Page } from "@/lib/types";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

const NAV: Array<{ section: string; items: NavItem[] }> = [
  {
    section: "Work",
    items: [
      { href: "/inbox", label: "Inbox", icon: Inbox },
      { href: "/leads", label: "Leads", icon: Users },
      { href: "/dashboard", label: "Analytics", icon: BarChart3 },
    ],
  },
  {
    section: "Setup",
    items: [
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/admin", label: "Admin", icon: ShieldCheck, adminOnly: true },
    ],
  },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const reloadMe = useCallback(async () => {
    try {
      const m = await api<Me>("/v1/me");
      // A workspace that hasn't finished setup goes to the wizard first (owners and admins).
      if (!m.organization.onboardedAt && (m.role === "owner" || m.role === "admin")) {
        router.replace("/onboarding");
        return;
      }
      setMe(m);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return router.replace("/sign-in");
      if (err instanceof ApiError && err.status === 403) return router.replace("/select-org");
      setError(err instanceof Error ? err.message : "Could not load your account");
    }
  }, [router]);

  useEffect(() => {
    void reloadMe();
  }, [reloadMe]);
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // How many conversations wait for a person: shown on the Inbox link.
  const waiting = useApi<Page<Conversation>>(me ? "/v1/conversations?control=human&limit=50" : null);
  const reloadWaiting = waiting.reload;
  useEffect(() => {
    if (!me) return;
    void reloadWaiting();
    const t = setInterval(() => void reloadWaiting(), 60_000);
    return () => clearInterval(t);
  }, [me, pathname, reloadWaiting]);
  const waitingCount = waiting.data?.items.length ?? 0;

  if (error)
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      </div>
    );
  if (!me)
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center gap-3 text-sm text-muted-foreground"
        aria-busy
      >
        <LogoMark className="animate-pulse motion-reduce:animate-none" />
        Loading your workspace…
      </div>
    );

  const isAdmin = me.role === "owner" || me.role === "admin";
  const nav = (
    <nav aria-label="Main" className="flex flex-col gap-5">
      {NAV.map(({ section, items }) => {
        const visible = items.filter((n) => !n.adminOnly || isAdmin);
        if (visible.length === 0) return null;
        return (
          <div key={section} className="flex flex-col gap-0.5">
            <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground">
              {section}
            </p>
            {visible.map(({ href, label, icon: Icon }) => {
              const active = pathname === href || pathname.startsWith(`${href}/`);
              const count = href === "/inbox" ? waitingCount : 0;
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "group flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    active
                      ? "bg-primary-soft text-primary-soft-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Icon
                    className={cn("size-[18px]", active ? "text-primary" : "text-subtle-foreground")}
                    aria-hidden
                  />
                  <span className="flex-1">{label}</span>
                  {count > 0 && (
                    <span
                      className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-bold text-warning-soft-foreground"
                      title={`${count} waiting for a person`}
                    >
                      {count}
                      <span className="sr-only"> waiting for a person</span>
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );

  const aiCard = (
    <div className="rounded-lg border border-border bg-canvas p-3">
      <p className="flex items-center gap-2 text-xs font-semibold">
        <Sparkles className="size-3.5 text-primary" aria-hidden />
        AI assistant is on
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Replies to new leads in under a minute. Take over any conversation from the inbox.
      </p>
    </div>
  );

  const footer = (
    <div className="flex items-center gap-3 border-t border-border pt-4">
      <Avatar name={me.user.name} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{me.user.name}</p>
        <p className="truncate text-xs text-muted-foreground">{me.user.email}</p>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-9"
        aria-label="Sign out"
        title="Sign out"
        onClick={async () => {
          await authClient.signOut();
          router.push("/sign-in");
        }}
      >
        <LogOut className="size-4" aria-hidden />
      </Button>
    </div>
  );

  const sidebar = (
    <>
      <div className="flex-1 overflow-y-auto">{nav}</div>
      {aiCard}
      {footer}
    </>
  );

  return (
    <MeContext.Provider value={{ me, reloadMe }}>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <div className="flex min-h-screen bg-canvas">
        <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col gap-6 border-r border-border bg-background p-4 lg:flex">
          <div className="px-1 pt-1">
            <Logo subtitle={me.organization.name} />
          </div>
          {sidebar}
        </aside>

        {open && (
          <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
            <button
              className="absolute inset-0 cursor-default bg-slate-900/40"
              aria-label="Close menu"
              onClick={() => setOpen(false)}
            />
            <aside className="relative flex h-full w-72 animate-fade-in flex-col gap-6 bg-background p-4">
              <div className="flex items-start justify-between">
                <Logo subtitle={me.organization.name} />
                <Button variant="ghost" size="icon" aria-label="Close menu" onClick={() => setOpen(false)}>
                  <X className="size-5" aria-hidden />
                </Button>
              </div>
              {sidebar}
            </aside>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-background/95 px-3 backdrop-blur lg:hidden">
            <Button variant="ghost" size="icon" aria-label="Open menu" onClick={() => setOpen(true)}>
              <Menu className="size-5" aria-hidden />
            </Button>
            <LogoMark className="size-8" />
            <span className="truncate font-semibold">{me.organization.name}</span>
          </header>
          <main id="main" className="flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
            {children}
          </main>
        </div>
      </div>
    </MeContext.Provider>
  );
}
