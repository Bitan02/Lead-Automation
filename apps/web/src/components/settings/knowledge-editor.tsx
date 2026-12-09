"use client";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { EmptyState, Field } from "@/components/page";
import { SaveBar } from "@/components/settings/save-bar";
import { useSave } from "@/components/settings/use-save";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, send } from "@/lib/api";
import type { Settings } from "@/lib/types";

type Doc = Settings["knowledge"][number];

/** Facts the AI may quote: hours, services, prices, policies. Anything else it won't claim. */
export function KnowledgeEditor({ initial }: { initial: Doc[] }) {
  const [docs, setDocs] = useState(initial);
  const [editing, setEditing] = useState<Doc | "new" | null>(initial.length ? null : "new");
  const [error, setError] = useState<string | null>(null);

  const remove = async (d: Doc) => {
    if (!window.confirm(`Delete “${d.title}”? The AI will stop using it.`)) return;
    try {
      await send("DELETE", `/v1/settings/knowledge/${d.id}`);
      setDocs((cur) => cur.filter((x) => x.id !== d.id));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        The AI only states facts it finds here or in your business description. Add opening hours, services,
        areas you cover, prices you&apos;re happy to share, and policies.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {docs.length === 0 && editing !== "new" && (
        <EmptyState title="Nothing here yet">
          Add your first document so the AI can answer common questions.
        </EmptyState>
      )}
      <ul className="flex flex-col gap-2">
        {docs.map((d) =>
          editing !== "new" && editing?.id === d.id ? (
            <li key={d.id}>
              <DocForm
                doc={d}
                onCancel={() => setEditing(null)}
                onSaved={(nd) => {
                  setDocs((cur) => cur.map((x) => (x.id === nd.id ? nd : x)));
                  setEditing(null);
                }}
              />
            </li>
          ) : (
            <li
              key={d.id}
              className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background p-4"
            >
              <div className="min-w-0">
                <p className="font-medium">{d.title}</p>
                <p className="line-clamp-2 text-sm text-muted-foreground">{d.body}</p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Edit ${d.title}`}
                  onClick={() => setEditing(d)}
                >
                  <Pencil className="size-4" aria-hidden />
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Delete ${d.title}`} onClick={() => remove(d)}>
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </div>
            </li>
          ),
        )}
      </ul>
      {editing === "new" ? (
        <DocForm
          onCancel={docs.length ? () => setEditing(null) : undefined}
          onSaved={(d) => {
            setDocs((cur) => [...cur, d]);
            setEditing(null);
          }}
        />
      ) : (
        <Button variant="outline" className="self-start" onClick={() => setEditing("new")}>
          <Plus className="size-4" aria-hidden /> Add a document
        </Button>
      )}
    </div>
  );
}

function DocForm({
  doc,
  onSaved,
  onCancel,
}: {
  doc?: Doc;
  onSaved: (d: Doc) => void;
  onCancel?: () => void;
}) {
  const [title, setTitle] = useState(doc?.title ?? "");
  const [body, setBody] = useState(doc?.body ?? "");
  const s = useSave();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    let saved: Doc | undefined;
    await s.run(async () => {
      saved = doc
        ? await send<Doc>("PUT", `/v1/settings/knowledge/${doc.id}`, { title, body })
        : await send<Doc>("POST", "/v1/settings/knowledge", { title, body });
    });
    if (saved) onSaved(saved);
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-lg border border-primary/30 bg-background p-4"
    >
      <Field label="Title" htmlFor="kb-title">
        <Input
          id="kb-title"
          required
          maxLength={200}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Opening hours"
        />
      </Field>
      <Field label="Content" htmlFor="kb-body">
        <Textarea
          id="kb-body"
          required
          rows={5}
          maxLength={20000}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Monday to Friday 9am–5pm, Saturday 10am–2pm. Closed on public holidays."
        />
      </Field>
      <div className="flex items-start gap-2">
        <SaveBar
          saving={s.saving}
          saved={false}
          error={s.error}
          label={doc ? "Save changes" : "Add document"}
        />
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
