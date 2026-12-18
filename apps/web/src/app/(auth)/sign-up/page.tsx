"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { FormError } from "@/components/form-error";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 48);
}

export default function SignUpPage() {
  const router = useRouter();
  const [form, setForm] = useState({ name: "", business: "", email: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [k]: e.target.value });

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const signUp = await authClient.signUp.email({
        name: form.name,
        email: form.email,
        password: form.password,
      });
      if (signUp.error) throw new Error(signUp.error.message ?? "Sign-up failed");
      // A short random suffix keeps slugs unique without asking the user to pick one.
      const slug = `${slugify(form.business) || "org"}-${Math.random().toString(36).slice(2, 6)}`;
      const org = await authClient.organization.create({ name: form.business, slug });
      if (org.error || !org.data) throw new Error(org.error?.message ?? "Could not create your organization");
      await authClient.organization.setActive({ organizationId: org.data.id });
      router.push("/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
      setPending(false);
    }
  }

  return (
    <Card className="border-0 bg-transparent sm:border sm:bg-background">
      <CardHeader className="px-0 sm:px-6">
        <CardTitle className="text-2xl font-bold">Create your account</CardTitle>
        <CardDescription>Reply to every new lead in under a minute.</CardDescription>
      </CardHeader>
      <CardContent className="px-0 sm:px-6">
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <FormError message={error} />
          <div className="flex flex-col gap-2">
            <Label htmlFor="name">Your name</Label>
            <Input id="name" autoComplete="name" required value={form.name} onChange={set("name")} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="business">Business name</Label>
            <Input
              id="business"
              autoComplete="organization"
              required
              value={form.business}
              onChange={set("business")}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="email">Work email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              required
              value={form.email}
              onChange={set("email")}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="new-password"
              minLength={10}
              required
              value={form.password}
              onChange={set("password")}
            />
            <p className="text-xs text-muted-foreground">At least 10 characters.</p>
          </div>
          <Button type="submit" disabled={pending}>
            {pending ? "Creating your workspace…" : "Create account"}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            Already have an account?{" "}
            <Link href="/sign-in" className="font-semibold text-primary hover:underline">
              Sign in
            </Link>
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
