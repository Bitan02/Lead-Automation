import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

// A dot plus text, so status never relies on color alone.
const badgeVariants = cva(
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold before:size-1.5 before:shrink-0 before:rounded-full before:bg-current before:opacity-80 before:content-['']",
  {
    variants: {
      tone: {
        neutral: "bg-muted text-muted-foreground",
        blue: "bg-primary-soft text-primary-soft-foreground",
        indigo: "bg-indigo-50 text-indigo-800",
        green: "bg-success-soft text-success-soft-foreground",
        amber: "bg-warning-soft text-warning-soft-foreground",
        red: "bg-destructive-soft text-destructive-soft-foreground",
        violet: "bg-violet-50 text-violet-800",
      },
      plain: { true: "before:hidden", false: "" },
    },
    defaultVariants: { tone: "neutral", plain: false },
  },
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({
  className,
  tone,
  plain,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone, plain }), className)} {...props} />;
}
