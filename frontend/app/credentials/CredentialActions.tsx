import { Ellipsis, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useRef } from "react";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Button } from "../../shared/ui/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../primitives/dropdown-menu";

export function CredentialActions({
  name,
  onEdit,
  onReplace,
  onDelete,
}: {
  name: string;
  /** Opens the credential's name and limits for editing. */
  onEdit?(): void;
  /** Replaces the secret; left out where a credential is no longer added this way. */
  onReplace?(): void;
  onDelete(): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef<"edit" | "replace" | "delete" | null>(null);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) pending.current = null;
      }}
    >
      <InfoTooltip label={`Actions for ${name}`}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="icon"
            aria-label={`Actions for ${name}`}
            className="shrink-0"
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
      </InfoTooltip>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const action = pending.current;
          if (!action) return;
          event.preventDefault();
          pending.current = null;
          trigger.current?.focus();
          if (action === "edit") onEdit?.();
          else if (action === "replace") onReplace?.();
          else onDelete();
        }}
      >
        {onEdit && (
          <DropdownMenuItem
            onSelect={() => {
              pending.current = "edit";
            }}
          >
            <Pencil aria-hidden="true" />
            Edit
          </DropdownMenuItem>
        )}
        {onReplace && (
          <DropdownMenuItem
            onSelect={() => {
              pending.current = "replace";
            }}
          >
            <RefreshCw aria-hidden="true" />
            Replace
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className="text-destructive data-[highlighted]:text-destructive"
          onSelect={() => {
            pending.current = "delete";
          }}
        >
          <Trash2 aria-hidden="true" />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
