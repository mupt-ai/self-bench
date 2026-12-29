import { Trash2 } from "lucide-react";
import React from "react";
import { type EvaluationRun, evaluationRequest } from "../../shared/api/evaluation";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { ConfirmDialog } from "../primitives/ConfirmDialog";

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
      <InfoTooltip label="Delete Run" side="left">
        <button
          type="button"
          aria-label="Delete Run"
          className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => setOpen(true)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
        </button>
      </InfoTooltip>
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
