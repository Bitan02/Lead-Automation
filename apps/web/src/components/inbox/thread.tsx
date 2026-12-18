"use client";
import { AlertCircle, Bot, Check, CheckCheck, Clock, Hand, Send, Sparkles, UserRound } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { can, useMe } from "@/components/me-context";
import { ChannelTag } from "@/components/channel";
import { StageBadge } from "@/components/stage-badge";
import { Avatar } from "@/components/ui/avatar";
import { FormError } from "@/components/form-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, send } from "@/lib/api";
import { dateTime, leadName, time } from "@/lib/format";
import type { Conversation, Message } from "@/lib/types";
import { cn } from "@/lib/utils";

const AUTHOR: Record<Message["author"], string> = {
  lead: "Lead",
  ai: "AI",
  human: "Staff",
  system: "System",
};

export function Thread({
  conversation,
  messages,
  onChanged,
  sandbox = false,
}: {
  conversation: Conversation;
  messages: Message[];
  onChanged: () => void;
  /** Test chat: the user plays the lead, so their messages go in as the lead's. */
  sandbox?: boolean;
}) {
  const { me } = useMe();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const mayReply = can(me.role, "reply");

  // Braces matter: scrollIntoView returns a Promise in newer browsers, and an effect may only return a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const body = draft.trim();
    if (!body) return;
    void act(async () => {
      if (sandbox) await send("POST", "/v1/sandbox/messages", { body });
      else
        await send(
          "POST",
          `/v1/conversations/${conversation.id}/messages`,
          { body },
          {
            "idempotency-key": crypto.randomUUID(),
          },
        );
      setDraft("");
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!sandbox && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-background px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <Avatar name={leadName(conversation.lead)} size="lg" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-base font-semibold">
                  <Link
                    href={`/leads/${conversation.lead.id}`}
                    className="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    {leadName(conversation.lead)}
                  </Link>
                </h2>
                <StageBadge stage={conversation.state} />
                {conversation.lead.optedOut && <Badge tone="red">Opted out</Badge>}
              </div>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 truncate text-xs text-muted-foreground">
                <ChannelTag channel={conversation.channel} />
                {[conversation.lead.phone, conversation.lead.email].filter(Boolean).map((v) => (
                  <span key={v} className="truncate">
                    <span aria-hidden>· </span>
                    {v}
                  </span>
                ))}
              </p>
            </div>
          </div>
          {mayReply &&
            (conversation.control === "ai" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => act(() => send("POST", `/v1/conversations/${conversation.id}/takeover`))}
              >
                <Hand className="size-4" aria-hidden /> Take over
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || conversation.lead.optedOut}
                onClick={() => act(() => send("POST", `/v1/conversations/${conversation.id}/release`))}
              >
                <Bot className="size-4" aria-hidden /> Hand back to AI
              </Button>
            ))}
        </div>
      )}

      {!sandbox && (
        <div
          className={cn(
            "flex items-center gap-2 border-b px-4 py-2 text-xs font-medium sm:px-5",
            conversation.control === "human"
              ? "border-amber-200 bg-warning-soft text-warning-soft-foreground"
              : "border-blue-100 bg-primary-soft text-primary-soft-foreground",
          )}
        >
          {conversation.control === "human" ? (
            <Hand className="size-3.5 shrink-0" aria-hidden />
          ) : (
            <Sparkles className="size-3.5 shrink-0" aria-hidden />
          )}
          {conversation.control === "human"
            ? "Staff has this conversation. The AI won't reply until someone hands it back."
            : "The AI is replying. Sending a message here takes the conversation over."}
        </div>
      )}

      <div
        className="min-h-0 flex-1 overflow-y-auto bg-canvas px-4 py-5 sm:px-6"
        aria-live="polite"
        aria-relevant="additions"
      >
        {messages.length === 0 && (
          <p className="py-10 text-center text-sm text-muted-foreground">No messages yet.</p>
        )}
        <ol className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.map((m) => (
            <MessageBubble key={m.id} m={m} sandbox={sandbox} />
          ))}
        </ol>
        <div ref={end} />
      </div>

      {(mayReply || sandbox) && (
        <form
          onSubmit={submit}
          className="flex flex-col gap-2 border-t border-border bg-background p-3 sm:px-5"
        >
          <FormError message={error} />
          <label htmlFor="reply" className="sr-only">
            {sandbox ? "Message as the lead" : "Reply to the lead"}
          </label>
          <div className="flex items-end gap-2 rounded-xl border border-border-strong bg-background p-1.5 transition-colors focus-within:border-primary focus-within:ring-3 focus-within:ring-primary/20">
            <Textarea
              id="reply"
              rows={2}
              value={draft}
              maxLength={1600}
              disabled={busy || (!sandbox && conversation.lead.optedOut)}
              placeholder={
                sandbox
                  ? "Write as a lead would, e.g. “Hi, I'm looking for a 3-bedroom house”"
                  : conversation.lead.optedOut
                    ? "This lead has opted out of messages"
                    : "Write a reply…"
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              className="min-h-11 resize-none border-0 shadow-none hover:border-0 focus-visible:ring-0"
            />
            <Button type="submit" size="icon" disabled={busy || !draft.trim()} aria-label="Send">
              <Send className="size-4" aria-hidden />
            </Button>
          </div>
          <p className="px-1 text-xs text-subtle-foreground">Enter to send · Shift+Enter for a new line</p>
        </form>
      )}
    </div>
  );
}

const STATUS: Record<string, { label: string; icon: typeof Check }> = {
  queued: { label: "Sending", icon: Clock },
  sending: { label: "Sending", icon: Clock },
  sent: { label: "Sent", icon: Check },
  delivered: { label: "Delivered", icon: CheckCheck },
  read: { label: "Read", icon: CheckCheck },
  failed: { label: "Not delivered", icon: AlertCircle },
};

function MessageBubble({ m, sandbox }: { m: Message; sandbox: boolean }) {
  if (m.author === "system")
    return (
      <li className="flex justify-center">
        <span className="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
          {m.body} · {time(m.createdAt)}
        </span>
      </li>
    );
  const mine = sandbox ? m.direction === "in" : m.direction === "out";
  const failed = m.status === "failed";
  const status = STATUS[m.status] ?? { label: m.status, icon: Check };
  const StatusIcon = status.icon;
  return (
    <li className={cn("flex animate-fade-in flex-col gap-1", mine ? "items-end" : "items-start")}>
      <div
        className={cn(
          "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed sm:max-w-[75%]",
          m.direction === "in"
            ? sandbox
              ? "rounded-br-md bg-primary text-primary-foreground"
              : "rounded-bl-md border border-border bg-background"
            : m.author === "human"
              ? "rounded-br-md border border-amber-200 bg-warning-soft text-amber-950"
              : sandbox
                ? "rounded-bl-md border border-border bg-background"
                : "rounded-br-md bg-primary text-primary-foreground",
          failed && "ring-2 ring-destructive ring-offset-1",
        )}
      >
        {m.subject && <p className="mb-1 font-semibold">{m.subject}</p>}
        {m.body}
      </div>
      <p className="flex items-center gap-1 px-1 text-xs text-subtle-foreground">
        {m.author === "ai" ? (
          <Bot className="size-3.5" aria-hidden />
        ) : (
          <UserRound className="size-3.5" aria-hidden />
        )}
        <span className="font-medium text-muted-foreground">{AUTHOR[m.author]}</span>
        <span aria-hidden>·</span>
        <time dateTime={m.createdAt} title={dateTime(m.createdAt)}>
          {time(m.createdAt)}
        </time>
        {m.direction === "out" && !sandbox && (
          <>
            <span aria-hidden>·</span>
            <span
              className={cn("inline-flex items-center gap-1", failed && "font-semibold text-destructive")}
            >
              <StatusIcon className="size-3.5" aria-hidden />
              {status.label}
              {m.errorCode ? ` (${m.errorCode})` : ""}
            </span>
          </>
        )}
      </p>
    </li>
  );
}
