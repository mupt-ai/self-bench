import { Ellipsis, Trash2 } from "lucide-react";
import { type ReactNode, useRef } from "react";
import type { TaskItem } from "../../shared/api/client";
import { Button } from "../../shared/ui/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../primitives/dropdown-menu";

export function TaskRowActions(
  props: { disabled: boolean } & (
    | { task: TaskItem; onDelete: () => void }
    | { label: string; children: ReactNode }
  ),
) {
  const { disabled } = props;
  const label =
    "task" in props
      ? `${props.task.title ?? props.task.taskId} from ${props.task.runId}`
      : props.label;
  const trigger = useRef<HTMLButtonElement>(null);
  const openingDialog = useRef(false);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) openingDialog.current = false;
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={`Task Actions for ${label}`}
          disabled={disabled}
          title={
            disabled
              ? "Task actions are unavailable during generation or deletion."
              : "Task Actions"
          }
          className="size-8"
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-40"
        onCloseAutoFocus={(event) => {
          if (!openingDialog.current) return;
          event.preventDefault();
          openingDialog.current = false;
          trigger.current?.focus();
          if ("onDelete" in props) props.onDelete();
        }}
      >
        {"children" in props ? (
          props.children
        ) : (
          <DropdownMenuItem
            className="text-destructive data-[highlighted]:text-destructive"
            onSelect={() => {
              openingDialog.current = true;
            }}
          >
            <Trash2 aria-hidden="true" />
            Delete Task
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
