import type { ItemInstance } from "@headless-tree/core";
import { Check, ChevronRight, FileText, Folder, FolderOpen, Minus } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../shared/ui/cn";
import type { CheckState, DocsNode } from "./docs-tree";

/** Every row is one height, so the tree draws only the rows in view. */
export const ROW = 32;

export function TreeRow({
  item,
  state,
  match,
  disabled,
  onCheck,
}: {
  item: ItemInstance<DocsNode>;
  state: CheckState;
  match?: string;
  disabled: boolean;
  onCheck(): void;
}) {
  const node = item.getItemData();
  const { index, level } = item.getItemMeta();
  const expanded = item.isExpanded();
  const Icon = node.folder ? (expanded ? FolderOpen : Folder) : FileText;
  const Mark = state === "mixed" ? Minus : Check;
  return (
    <div
      {...item.getProps()}
      role="treeitem"
      tabIndex={item.isFocused() ? 0 : -1}
      aria-checked={state === "mixed" ? "mixed" : state === "checked"}
      aria-disabled={disabled || undefined}
      title={item.getId()}
      style={{ top: index * ROW, paddingLeft: 8 + level * 20 }}
      className={cn(
        "absolute inset-x-1 flex h-8 cursor-default select-none items-center gap-2 rounded-sm pr-3 text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-faint">
        {node.folder && (
          <ChevronRight
            aria-hidden="true"
            className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
          />
        )}
      </span>
      {/* The row carries aria-checked and Space toggles it, so the box itself is only a target. */}
      <span
        aria-hidden="true"
        data-checkbox
        onClick={(event) => {
          event.stopPropagation();
          item.setFocused();
          onCheck();
        }}
        className={cn(
          "relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm border transition-colors",
          state === "unchecked"
            ? "border-foreground/30 hover:border-foreground/60"
            : "border-foreground bg-foreground",
        )}
      >
        {state !== "unchecked" && <Mark strokeWidth={3} className="size-3 text-background" />}
      </span>
      <Icon aria-hidden="true" className="size-4 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 truncate">{highlight(node.name, match)}</span>
      {node.folder && node.files > 0 && (
        <span className="shrink-0 text-[13px] text-faint tabular-nums">
          {node.files.toLocaleString()}
        </span>
      )}
    </div>
  );
}

function highlight(name: string, needle?: string): ReactNode {
  const at = needle && !needle.includes("/") ? name.toLowerCase().indexOf(needle) : -1;
  if (!needle || at < 0) return name;
  return (
    <>
      {name.slice(0, at)}
      <mark className="rounded-[2px] bg-brand/25 text-foreground">
        {name.slice(at, at + needle.length)}
      </mark>
      {name.slice(at + needle.length)}
    </>
  );
}
