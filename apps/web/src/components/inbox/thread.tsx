"use client";
import { Bot, Hand, Send, UserRound } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { can, useMe } from "@/components/me-context";
import { StageBadge } from "@/components/stage-badge";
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
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate font-semibold">
                <Link href={`/leads/${conversation.lead.id}`} className="hover:underline">
                  {leadName(conversation.lead)}
                </Link>
              </h2>
              <StageBadge stage={conversation.state} />
              {conversation.lead.optedOut && <Badge tone="red">Opted out</Badge>}
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {[conversation.lead.phone, conversation.lead.email].filter(Boolean).join(" · ")} ·{" "}
              {conversation.channel.toUpperCase()}
            </p>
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
                variant="outline"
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
            "border-b px-4 py-2 text-xs",
            conversation.control === "human"
              ? "border-amber-200 bg-amber-50 text-amber-900"
              : "border-border bg-muted/40 text-muted-foreground",
          )}
        >
          {conversation.control === "human"
            ? "Staff has this conversation. The AI won't reply until someone hands it back."
            : "The AI is replying. Sending a message here takes the conversation over."}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" aria-live="polite" aria-relevant="additions">
        {messages.length === 0 && (
          <p className="text-center text-sm text-muted-foreground">No messages yet.</p>
        )}
        <ol className="flex flex-col gap-3">
          {messages.map((m) => (
            <MessageBubble key={m.id} m={m} sandbox={sandbox} />
          ))}
        </ol>
        <div ref={end} />
      </div>

      {(mayReply || sandbox) && (
        <form onSubmit={submit} className="flex flex-col gap-2 border-t border-border p-3">
          <FormError message={error} />
          <label htmlFor="reply" className="sr-only">
            {sandbox ? "Message as the lead" : "Reply to the lead"}
          </label>
          <div className="flex items-end gap-2">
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
              className="min-h-11 resize-none"
            />
            <Button type="submit" disabled={busy || !draft.trim()} aria-label="Send">
              <Send className="size-4" aria-hidden />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Enter to send · Shift+Enter for a new line</p>
        </form>
      )}
    </div>
  );
}

function MessageBubble({ m, sandbox }: { m: Message; sandbox: boolean }) {
  if (m.author === "system")
    return (
      <li className="text-center text-xs text-muted-foreground">
        {m.body} · {time(m.createdAt)}
      </li>
    );
  const mine = sandbox ? m.direction === "in" : m.direction === "out";
  const failed = m.status === "failed";
  return (
    <li className={cn("flex flex-col gap-1", mine ? "items-end" : "items-start")}>
      <div
        className={cn(
          "max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-sm",
          m.direction === "in"
            ? sandbox
              ? "rounded-br-sm bg-primary text-primary-foreground"
              : "rounded-bl-sm border border-border bg-background"
            : m.author === "human"
              ? "rounded-br-sm bg-amber-100 text-amber-950"
              : sandbox
                ? "rounded-bl-sm border border-border bg-background"
                : "rounded-br-sm bg-primary text-primary-foreground",
          failed && "ring-2 ring-destructive",
        )}
      >
        {m.subject && <p className="mb-1 font-medium">{m.subject}</p>}
        {m.body}
      </div>
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        {m.author === "ai" ? (
          <Bot className="size-3" aria-hidden />
        ) : (
          <UserRound className="size-3" aria-hidden />
        )}
        <span>{AUTHOR[m.author]}</span>
        <span aria-hidden>·</span>
        <time dateTime={m.createdAt} title={dateTime(m.createdAt)}>
          {time(m.createdAt)}
        </time>
        {m.direction === "out" && !sandbox && (
          <>
            <span aria-hidden>·</span>
            <span className={cn(failed && "font-medium text-destructive")}>
              {m.status}
              {m.errorCode ? ` (${m.errorCode})` : ""}
            </span>
          </>
        )}
      </p>
    </li>
  );
}
