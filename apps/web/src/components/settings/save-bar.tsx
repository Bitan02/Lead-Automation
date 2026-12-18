"use client";
import { Check } from "lucide-react";
import { FormError } from "@/components/form-error";
import { Button } from "@/components/ui/button";

/** Submit button with saving/saved feedback and the error, if any. */
export function SaveBar({
  saving,
  saved,
  error,
  label = "Save",
  disabled,
}: {
  saving: boolean;
  saved: boolean;
  error: string | null;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <FormError message={error} />
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={saving || disabled}>
          {saving ? "Saving…" : label}
        </Button>
        {saved && !saving && (
          <span className="flex items-center gap-1 text-sm text-success-soft-foreground" role="status">
            <Check className="size-4" aria-hidden /> Saved
          </span>
        )}
      </div>
    </div>
  );
}
