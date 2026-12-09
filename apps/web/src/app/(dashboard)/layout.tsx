"use client";
import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { data: session } = authClient.useSession();
  const { data: org } = authClient.useActiveOrganization();

  return (
    <div className="min-h-screen bg-muted">
      <header className="border-b border-border bg-background">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4">
          <div className="flex items-center gap-3">
            <span className="font-semibold">Lead Automation</span>
            {org && (
              <span className="rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">{org.name}</span>
            )}
          </div>
          <div className="flex items-center gap-3 text-sm">
            {session && <span className="text-muted-foreground">{session.user.email}</span>}
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                await authClient.signOut();
                router.push("/sign-in");
              }}
            >
              <LogOut className="size-4" aria-hidden /> Sign out
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
    </div>
  );
}
