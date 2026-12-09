"use client";
import { BarChart3, Inbox, LogOut, Menu, Settings, ShieldCheck, Users, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { MeContext } from "@/components/me-context";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import type { Me } from "@/lib/types";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/inbox", label: "Inbox", icon: Inbox },
  { href: "/leads", label: "Leads", icon: Users },
  { href: "/dashboard", label: "Analytics", icon: BarChart3 },
  { href: "/settings", label: "Settings", icon: Settings },
  { href: "/admin", label: "Admin", icon: ShieldCheck, adminOnly: true },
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
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground" aria-busy>
        Loading…
      </div>
    );

  const isAdmin = me.role === "owner" || me.role === "admin";
  const nav = (
    <nav aria-label="Main" className="flex flex-col gap-1">
      {NAV.filter((n) => !n.adminOnly || isAdmin).map(({ href, label, icon: Icon }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
              active
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden />
            {label}
          </Link>
        );
      })}
    </nav>
  );

  const footer = (
    <div className="flex flex-col gap-2 border-t border-border pt-3 text-sm">
      <div className="min-w-0 px-1">
        <p className="truncate font-medium">{me.user.name}</p>
        <p className="truncate text-xs text-muted-foreground">{me.user.email}</p>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="justify-start"
        onClick={async () => {
          await authClient.signOut();
          router.push("/sign-in");
        }}
      >
        <LogOut className="size-4" aria-hidden /> Sign out
      </Button>
    </div>
  );

  return (
    <MeContext.Provider value={{ me, reloadMe }}>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <div className="flex min-h-screen bg-muted/50">
        <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col gap-6 border-r border-border bg-background p-4 lg:flex">
          <Brand org={me.organization.name} />
          <div className="flex-1">{nav}</div>
          {footer}
        </aside>

        {open && (
          <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
            <button
              className="absolute inset-0 bg-black/30"
              aria-label="Close menu"
              onClick={() => setOpen(false)}
            />
            <aside className="relative flex h-full w-64 flex-col gap-6 bg-background p-4">
              <div className="flex items-start justify-between">
                <Brand org={me.organization.name} />
                <Button variant="ghost" size="sm" aria-label="Close menu" onClick={() => setOpen(false)}>
                  <X className="size-4" aria-hidden />
                </Button>
              </div>
              <div className="flex-1">{nav}</div>
              {footer}
            </aside>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 items-center gap-3 border-b border-border bg-background px-4 lg:hidden">
            <Button variant="ghost" size="sm" aria-label="Open menu" onClick={() => setOpen(true)}>
              <Menu className="size-5" aria-hidden />
            </Button>
            <span className="font-semibold">{me.organization.name}</span>
          </header>
          <main id="main" className="flex-1 px-4 py-6 lg:px-8">
            {children}
          </main>
        </div>
      </div>
    </MeContext.Provider>
  );
}

function Brand({ org }: { org: string }) {
  return (
    <div className="flex items-center gap-2 px-1">
      <span
        aria-hidden
        className="flex size-8 items-center justify-center rounded-md bg-primary text-sm font-bold text-primary-foreground"
      >
        LA
      </span>
      <div className="min-w-0">
        <p className="text-sm font-semibold leading-tight">Lead Automation</p>
        <p className="truncate text-xs text-muted-foreground">{org}</p>
      </div>
    </div>
  );
}
