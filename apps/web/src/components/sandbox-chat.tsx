"use client";
import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { ReasoningPanel } from "@/components/inbox/reasoning";
import { Thread } from "@/components/inbox/thread";
import { Button } from "@/components/ui/button";
import { api, errorMessage, send } from "@/lib/api";
import { useApi, useInboxEvents } from "@/lib/hooks";
import type { AgentRun, Conversation, Message } from "@/lib/types";

/**
 * Chat with your own AI as if you were a lead. Uses your real settings, but nothing is sent to a
 * phone, nothing is booked on your real calendar, and the test lead isn't counted anywhere.
 */
export function SandboxChat({ showReasoning = true }: { showReasoning?: boolean }) {
  const [convId, setConvId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const thread = useApi<Conversation & { messages: Message[] }>(
    convId ? `/v1/conversations/${convId}` : null,
  );
  const runs = useApi<{ items: AgentRun[] }>(convId ? `/v1/conversations/${convId}/runs` : null);

  useEffect(() => {
    api<{ conversationId: string | null }>("/v1/sandbox")
      .then((r) => setConvId(r.conversationId))
      .catch((err) => setError(errorMessage(err)));
  }, []);

  useInboxEvents(
    (e) => {
      if (e.conversationId !== convId) return;
      void thread.reload();
      if (e.kinds.includes("agent_runs")) void runs.reload();
    },
    () => {
      void thread.reload();
      void runs.reload();
    },
  );

  const waiting =
    thread.data?.messages.length && thread.data.messages[thread.data.messages.length - 1]!.direction === "in";

  const empty: Conversation = {
    id: "sandbox",
    channel: "sms",
    state: "NEW",
    control: "ai",
    version: 0,
    lastInboundAt: null,
    lastOutboundAt: null,
    updatedAt: new Date().toISOString(),
    lead: { id: "", name: "Test Lead", phone: null, email: null, optedOut: false },
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          You&apos;re the lead. Replies use your real settings; nothing is sent or booked for real.
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={!convId}
          onClick={async () => {
            await send("DELETE", "/v1/sandbox");
            setConvId(null);
            thread.setData(undefined);
            runs.setData(undefined);
          }}
        >
          <RotateCcw className="size-4" aria-hidden /> Start over
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="grid gap-3 lg:grid-cols-[1fr_22rem]">
        <div className="h-[32rem] overflow-hidden rounded-lg border border-border bg-background">
          <Thread
            sandbox
            conversation={thread.data ?? empty}
            messages={thread.data?.messages ?? []}
            onChanged={async () => {
              if (!convId) {
                const r = await api<{ conversationId: string | null }>("/v1/sandbox");
                setConvId(r.conversationId);
              } else void thread.reload();
            }}
          />
        </div>
        {showReasoning && (
          <div className="h-[32rem] overflow-hidden rounded-lg border border-border bg-muted/30">
            <ReasoningPanel runs={runs.data?.items ?? []} loading={runs.loading} />
          </div>
        )}
      </div>
      {waiting ? (
        <p className="text-xs text-muted-foreground" role="status">
          The AI is writing…
        </p>
      ) : null}
    </div>
  );
}
