"use client";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { authClient } from "@/lib/auth-client";

export default function SelectOrgPage() {
  const router = useRouter();
  const { data: orgs, isPending } = authClient.useListOrganizations();

  return (
    <Card className="mx-auto max-w-md">
      <CardHeader>
        <CardTitle>Choose a workspace</CardTitle>
        <CardDescription>You belong to more than one organization, or none is selected.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        {orgs?.length === 0 && (
          <p className="text-sm text-muted-foreground">You are not a member of any organization yet.</p>
        )}
        {orgs?.map((o) => (
          <Button
            key={o.id}
            variant="outline"
            onClick={async () => {
              await authClient.organization.setActive({ organizationId: o.id });
              router.push("/dashboard");
            }}
          >
            {o.name}
          </Button>
        ))}
      </CardContent>
    </Card>
  );
}
