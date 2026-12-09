"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { FormError } from "@/components/form-error";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError } from "@/lib/api";

interface Me {
  user: { id: string; name: string; email: string };
  organization: { id: string; name: string; timezone: string };
  role: string;
}

export default function DashboardPage() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Me>("/v1/me")
      .then(setMe)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) return router.replace("/sign-in");
        if (err instanceof ApiError && err.status === 403) return router.replace("/select-org");
        setError(err instanceof Error ? err.message : "Could not load your account");
      });
  }, [router]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          {me ? `Welcome, ${me.user.name.split(" ")[0]}` : "Loading…"}
        </h1>
        <p className="text-sm text-muted-foreground">The inbox, leads and analytics arrive in Phase 6.</p>
      </div>
      <FormError message={error} />
      {me && (
        <Card>
          <CardHeader>
            <CardTitle>{me.organization.name}</CardTitle>
            <CardDescription>
              Your role: <span className="font-medium text-foreground">{me.role.replace("_", " ")}</span> ·
              Time zone: {me.organization.timezone}
            </CardDescription>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            Next steps: connect a calendar, connect SMS or email, and set your qualification questions.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
