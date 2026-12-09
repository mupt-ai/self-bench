import React from "react";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Button } from "../primitives/ui";
import { evaluationRequest } from "./api";

/** Stops a live run or batch after confirmation; finished trials keep their results. */
export function CancelEvaluation<Result>({
  endpoint,
  subject,
  onCancelled,
}: {
  endpoint: string;
  subject: "Run";
  onCancelled(result: Result): void;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Cancel {subject}</Button>
      {open && (
        <ConfirmDialog
          title={`Cancel ${subject}?`}
          cancelLabel="Keep Running"
          confirmLabel={`Cancel ${subject}`}
          busyLabel="Cancelling…"
          failure={`Could not cancel the ${subject.toLowerCase()}.`}
          onClose={() => setOpen(false)}
          onConfirm={async () => {
            onCancelled(await evaluationRequest<Result>(endpoint, {}));
            setOpen(false);
          }}
        >
          Running trials are stopped and queued trials never start. Finished trials keep their
          results. This cannot be resumed.
        </ConfirmDialog>
      )}
    </>
  );
}
