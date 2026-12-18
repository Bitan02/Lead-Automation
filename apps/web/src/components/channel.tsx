import { Mail, MessageCircle, MessageSquareText } from "lucide-react";
import { CHANNEL_LABEL } from "@/lib/format";
import type { Channel } from "@/lib/types";
import { cn } from "@/lib/utils";

const ICON = { sms: MessageSquareText, whatsapp: MessageCircle, email: Mail } as const;

/** Channel as an icon plus its name (never the icon alone). */
export function ChannelTag({ channel, className }: { channel: Channel; className?: string }) {
  const Icon = ICON[channel] ?? MessageSquareText;
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs text-muted-foreground", className)}>
      <Icon className="size-3.5" aria-hidden />
      {CHANNEL_LABEL[channel] ?? channel}
    </span>
  );
}
