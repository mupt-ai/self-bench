import React from "react";
import { Button } from "../../shared/ui/ui";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { type BatchRepoId, cancelBatch } from "./batch-api";

export function CancelBatch({
  repoId,
  runId,
  onCancelled,
}: {
  repoId: BatchRepoId;
  runId: string;
  onCancelled(): void;
}) {
  const [open, setOpen] = React.useState(false);
  const [requested, setRequested] = React.useState(false);
  return (
    <>
      <Button disabled={requested} onClick={() => setOpen(true)}>
        {requested ? "Cancellation Requested…" : "Cancel Batch"}
      </Button>
      {open && (
        <ConfirmDialog
          title="Cancel Batch?"
          cancelLabel="Keep Running"
          confirmLabel="Cancel Batch"
          busyLabel="Cancelling…"
          failure="Could not cancel batch."
          onClose={() => setOpen(false)}
          onConfirm={async () => {
            await cancelBatch(repoId, runId);
            setRequested(true);
            setOpen(false);
            onCancelled();
          }}
        >
          Stop generation for this batch? Tasks already generated will remain in the dataset.
        </ConfirmDialog>
      )}
    </>
  );
}
