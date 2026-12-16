import { Pencil } from "lucide-react";
import { useId, useState } from "react";
import type { DocsIdea } from "../../../../src/contracts/docs-suggestions";
import { Button, controlStyles, fieldStyles, Input, Select } from "../primitives/ui";

export function IdeaFields({ idea, change }: { idea: DocsIdea; change: (idea: DocsIdea) => void }) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <label htmlFor={`${id}-title`} className={fieldStyles}>
          Title
          <Input
            id={`${id}-title`}
            maxLength={120}
            value={idea.title}
            placeholder="Message Delivery"
            onChange={(e) => change({ ...idea, title: e.target.value })}
          />
        </label>
        <label htmlFor={`${id}-difficulty`} className={fieldStyles}>
          Difficulty
          <Select
            id={`${id}-difficulty`}
            value={idea.difficulty}
            onChange={(e) =>
              change({ ...idea, difficulty: e.target.value as DocsIdea["difficulty"] })
            }
          >
            <option value="easy">Easy</option>
            <option value="medium">Medium</option>
            <option value="hard">Hard</option>
          </Select>
        </label>
      </div>
      <label className={fieldStyles}>
        Description
        <textarea
          rows={4}
          className={`${controlStyles} h-auto resize-y py-2`}
          maxLength={14000}
          value={idea.description}
          placeholder="Use the SDK in a new project to send a message and verify delivery."
          onChange={(e) => change({ ...idea, description: e.target.value })}
        />
      </label>
    </div>
  );
}

export function Idea({
  idea,
  selected,
  change,
  toggle,
}: {
  idea: DocsIdea;
  selected: boolean;
  change: (idea: DocsIdea) => void;
  toggle: () => void;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div
      className={`grid min-w-0 gap-3 rounded-lg border p-3 ${selected ? "border-brand/60 bg-brand/5" : "border-border"}`}
    >
      <div className="flex items-start gap-2">
        <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 accent-brand"
            checked={selected}
            onChange={toggle}
            aria-label={idea.title || "Untitled Task"}
          />
          <span className="min-w-0 wrap-anywhere">
            <span className="text-sm font-medium">{idea.title || "Untitled Task"}</span>
            {!editing && (
              <span className="mt-1 block text-sm leading-5 text-muted-foreground">
                {idea.description}
              </span>
            )}
          </span>
        </label>
        <Button
          size="small"
          aria-label={editing ? "Finish Editing" : `Edit ${idea.title}`}
          aria-expanded={editing}
          onClick={() => setEditing(!editing)}
        >
          {editing ? "Finish Editing" : <Pencil className="size-3.5" aria-hidden="true" />}
        </Button>
      </div>
      {editing && <IdeaFields idea={idea} change={change} />}
    </div>
  );
}
