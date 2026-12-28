import React, { type ReactNode } from "react";
import { Button, Notice } from "../../shared/ui/ui";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "./Dialog";

/**
 * A small dialog that asks before a destructive action. The cancel button has focus first. While
 * `onConfirm` runs the dialog is busy and cannot be dismissed, and a rejection shows its message
 * (or `failure`) and lets the user try again. When `onConfirm` succeeds the dialog stays busy, so
 * it must close the dialog itself, usually by unmounting it.
 */
export function ConfirmDialog({
  title,
  children,
  cancelLabel = "Cancel",
  confirmLabel,
  busyLabel,
  failure,
  onConfirm,
  onClose,
}: {
  title: ReactNode;
  /** What the action does, shown as the dialog's description. */
  children: ReactNode;
  /** The button that dismisses the dialog; defaults to "Cancel". */
  cancelLabel?: string;
  confirmLabel: string;
  /** The confirm button's label while `onConfirm` runs. */
  busyLabel: string;
  /** The error shown when `onConfirm` rejects with something that is not an `Error`. */
  failure: string;
  onConfirm(): Promise<void> | void;
  onClose(): void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const submitting = React.useRef(false);
  const cancel = React.useRef<HTMLButtonElement>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();
  const confirm = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : failure);
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <Dialog
      initialFocus={cancel}
      onDismiss={onClose}
      busy={busy}
      size="small"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <DialogHeader title={title} titleId={titleId} onClose={onClose} busy={busy} />
      <DialogBody>
        <p id={descriptionId} className="break-words text-sm leading-6 text-muted-foreground">
          {children}
        </p>
        {error && <Notice>{error}</Notice>}
      </DialogBody>
      <DialogFooter>
        <Button ref={cancel} disabled={busy} onClick={onClose}>
          {cancelLabel}
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
          {busy ? busyLabel : confirmLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
