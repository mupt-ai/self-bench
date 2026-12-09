import React from "react";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Button } from "../primitives/ui";
import { type EvaluationRun, evaluationRequest } from "./api";

/**
 * Deletes a run after confirmation: it leaves Results, the chart and new releases, and is stopped
 * first if it is still running.
 */
export function DeleteRun({
  endpoint,
  live,
  onDeleted,
}: {
  /** The run's delete action. */
  endpoint: string;
  /** Whether the run is still queued or running, which deleting stops. */
  live: boolean;
  onDeleted(run: EvaluationRun): void;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Delete Run</Button>
      {open && (
        <ConfirmDialog
          title="Delete Run?"
          cancelLabel="Keep Run"
          confirmLabel="Delete Run"
          busyLabel="Deleting…"
          failure="Could not delete the run."
          onClose={() => setOpen(false)}
          onConfirm={async () => onDeleted(await evaluationRequest<EvaluationRun>(endpoint, {}))}
        >
          {live ? "Its running trials are stopped, and its" : "Its"} results leave this page, the
          chart and new releases. Releases already published keep showing them.
        </ConfirmDialog>
      )}
    </>
  );
}
