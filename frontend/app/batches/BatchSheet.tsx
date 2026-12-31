import { Layers } from "lucide-react";
import { type ReactNode, useId, useRef } from "react";
import { Button } from "../../shared/ui/ui";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";

export function GenerateBatchButton({
  disabled,
  title,
  onClick,
}: {
  disabled: boolean;
  /** Why the button is disabled, when it is not plain from the page. */
  title?: string | undefined;
  onClick(): void;
}) {
  return (
    <Button
      type="button"
      variant="primary"
      aria-haspopup="dialog"
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <Layers className="size-4" aria-hidden="true" />
      Generate Batch
    </Button>
  );
}

export function BatchSheet({
  fullName,
  busy,
  canGenerate,
  onClose,
  onGenerate,
  children,
  summary,
}: {
  fullName: string;
  busy: boolean;
  canGenerate: boolean;
  onClose(): void;
  onGenerate(): void;
  children: ReactNode;
  summary: ReactNode;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  return (
    <Dialog
      aria-labelledby={titleId}
      size="large"
      placement="right"
      closedby="closerequest"
      className="overflow-hidden max-sm:max-w-none max-sm:border-l-0"
      initialFocus={closeButton}
      busy={busy}
      onDismiss={onClose}
    >
      <form
        className="flex h-full min-w-0 flex-col [&>header]:shrink-0"
        onSubmit={(event) => {
          event.preventDefault();
          onGenerate();
        }}
      >
        <DialogHeader
          title="Generate Batch"
          titleId={titleId}
          description={<span className="font-mono">{fullName}</span>}
          onClose={onClose}
          closeRef={closeButton}
          busy={busy}
        />
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
          {children}
        </div>
        <DialogFooter className="shrink-0 justify-between bg-card">
          {summary}
          <Button type="submit" variant="primary" disabled={busy || !canGenerate}>
            {busy ? "Starting…" : "Generate"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
