"use client";
import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { MeContext } from "@/components/me-context";
import { SandboxChat } from "@/components/sandbox-chat";
import { BookingForm, DEFAULT_RULE } from "@/components/settings/booking-form";
import { BusinessForm, DEFAULT_AGENT } from "@/components/settings/business-form";
import { IntegrationsPanel } from "@/components/settings/integrations-panel";
import { KnowledgeEditor } from "@/components/settings/knowledge-editor";
import { QuestionsForm } from "@/components/settings/questions-form";
import { FormError } from "@/components/form-error";
import { Button } from "@/components/ui/button";
import { api, ApiError, errorMessage, send } from "@/lib/api";
import type { Me, Question, Settings } from "@/lib/types";
import { cn } from "@/lib/utils";

const STEPS = [
  { id: "business", title: "Your business", blurb: "Who you are and how the AI should sound." },
  { id: "questions", title: "Qualifying questions", blurb: "What the AI needs to know before booking." },
  { id: "booking", title: "Booking", blurb: "When leads can book, and where it goes." },
  { id: "knowledge", title: "Knowledge", blurb: "Facts the AI may share. Optional, but it helps." },
  { id: "test", title: "Try it", blurb: "Chat with your AI as if you were a lead." },
] as const;

const STARTER_QUESTIONS: Question[] = [
  { key: "service", prompt: "What can we help you with?", type: "text", required: true },
  { key: "timeline", prompt: "When are you hoping to get started?", type: "text", required: true },
];

/** First-run setup. Each step saves on "Continue", so leaving halfway keeps what's done. */
export default function OnboardingPage() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [m, s] = await Promise.all([api<Me>("/v1/me"), api<Settings>("/v1/settings")]);
      if (m.organization.onboardedAt) return router.replace("/inbox");
      setMe(m);
      setSettings(s);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return router.replace("/sign-in");
      if (err instanceof ApiError && err.status === 403) return router.replace("/select-org");
      setError(errorMessage(err));
    }
  }, [router]);
  useEffect(() => {
    void load();
  }, [load]);

  const next = async () => {
    setSettings(await api<Settings>("/v1/settings"));
    setStep((s) => Math.min(s + 1, STEPS.length - 1));
    window.scrollTo({ top: 0 });
  };

  const finish = async () => {
    setFinishing(true);
    setError(null);
    try {
      await send("POST", "/v1/onboarding/complete");
      router.replace("/inbox");
    } catch (err) {
      setError(errorMessage(err));
      setFinishing(false);
    }
  };

  if (error && !settings)
    return (
      <p role="alert" className="text-center text-sm text-destructive">
        {error}
      </p>
    );
  if (!me || !settings) return <p className="text-center text-sm text-muted-foreground">Loading…</p>;
  const current = STEPS[step]!;

  return (
    <MeContext.Provider value={{ me, reloadMe: load }}>
      <div className="mx-auto flex max-w-4xl flex-col gap-6">
        <header className="flex flex-col gap-1">
          <p className="text-sm text-muted-foreground">Setting up {me.organization.name}</p>
          <h1 className="text-2xl font-semibold tracking-tight">Let&apos;s get your AI assistant ready</h1>
        </header>

        <nav aria-label="Setup progress">
          <ol className="grid grid-cols-5 gap-2">
            {STEPS.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={i > step}
                  onClick={() => setStep(i)}
                  aria-current={i === step ? "step" : undefined}
                  className="flex w-full cursor-pointer flex-col gap-1.5 text-left disabled:cursor-default"
                >
                  <span className={cn("h-1.5 rounded-full", i <= step ? "bg-primary" : "bg-border")} />
                  <span
                    className={cn(
                      "hidden items-center gap-1 text-xs sm:flex",
                      i === step ? "font-medium text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {i < step && <Check className="size-3" aria-hidden />}
                    {s.title}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </nav>

        <section
          aria-labelledby="step-title"
          className="rounded-lg border border-border bg-background p-5 sm:p-6"
        >
          <p className="text-xs font-medium text-muted-foreground">
            Step {step + 1} of {STEPS.length}
          </p>
          <h2 id="step-title" className="text-xl font-semibold">
            {current.title}
          </h2>
          <p className="mb-5 text-sm text-muted-foreground">{current.blurb}</p>

          {current.id === "business" && (
            <BusinessForm
              compact
              initial={settings.agent ?? DEFAULT_AGENT(settings.organization.name, me.user.email)}
              submitLabel="Save and continue"
              onSaved={next}
            />
          )}
          {current.id === "questions" && (
            <QuestionsForm
              initial={settings.questions.length ? settings.questions : STARTER_QUESTIONS}
              submitLabel="Save and continue"
              onSaved={next}
            />
          )}
          {current.id === "booking" && (
            <div className="flex flex-col gap-6">
              <BookingForm
                initial={settings.bookingRule ?? DEFAULT_RULE}
                timezone={settings.organization.timezone}
                submitLabel="Save and continue"
                onSaved={next}
              />
              <div className="border-t border-border pt-5">
                <h3 className="mb-3 font-medium">Calendar (optional now)</h3>
                <IntegrationsPanel compact />
              </div>
            </div>
          )}
          {current.id === "knowledge" && (
            <div className="flex flex-col gap-5">
              <KnowledgeEditor initial={settings.knowledge} />
              <Button className="self-start" onClick={next}>
                Continue
              </Button>
            </div>
          )}
          {current.id === "test" && (
            <div className="flex flex-col gap-5">
              <SandboxChat />
              <div className="flex flex-col gap-2 border-t border-border pt-5">
                <FormError message={error} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button onClick={finish} disabled={finishing}>
                    {finishing ? "Finishing…" : "Finish setup"}
                  </Button>
                  <p className="text-sm text-muted-foreground">
                    You can change everything later in Settings.
                  </p>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </MeContext.Provider>
  );
}
