import type * as React from "react";
import { cn } from "@/lib/utils";

/** Native select: accessible and keyboard-friendly by default. */
export function Select({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      className={cn(
        "h-10 rounded-md border border-border bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50 cursor-pointer",
        className,
      )}
      {...props}
    />
  );
}
