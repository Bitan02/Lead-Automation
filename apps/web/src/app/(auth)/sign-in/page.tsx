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

const googleEnabled = process.env.NEXT_PUBLIC_GOOGLE_ENABLED === "true";

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { error } = await authClient.signIn.email({ email, password });
    setPending(false);
    if (error) return setError(error.message ?? "Sign-in failed");
    router.push("/dashboard");
  }

  async function sendMagicLink() {
    if (!email) return setError("Enter your email first");
    setError(null);
    const { error } = await authClient.signIn.magicLink({ email, callbackURL: "/dashboard" });
    if (error) return setError(error.message ?? "Could not send the link");
    setNotice("Check your email for a sign-in link.");
  }

  return (
    <Card className="border-0 bg-transparent sm:border sm:bg-background">
      <CardHeader className="px-0 sm:px-6">
        <CardTitle className="text-2xl font-bold">Sign in</CardTitle>
        <CardDescription>Welcome back. Your leads are waiting.</CardDescription>
      </CardHeader>
      <CardContent className="px-0 sm:px-6">
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <FormError message={error} />
          {notice && <p className="rounded-md bg-muted px-3 py-2 text-sm">{notice}</p>}
          <div className="flex flex-col gap-2">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <Button type="submit" disabled={pending || !password}>
            {pending ? "Signing in…" : "Sign in"}
          </Button>
          <div className="flex items-center gap-3 text-xs text-subtle-foreground" aria-hidden>
            <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
          </div>
          <Button type="button" variant="outline" onClick={sendMagicLink}>
            Email me a sign-in link
          </Button>
          {googleEnabled && (
            <Button
              type="button"
              variant="outline"
              onClick={() => authClient.signIn.social({ provider: "google", callbackURL: "/dashboard" })}
            >
              Continue with Google
            </Button>
          )}
          <p className="text-center text-sm text-muted-foreground">
            New here?{" "}
            <Link href="/sign-up" className="font-semibold text-primary hover:underline">
              Create an account
            </Link>
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
