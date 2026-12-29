import React from "react";
import { evaluationRequest } from "../../shared/api/evaluation";
import { Button } from "../../shared/ui/ui";

/** Signals a blocked evaluation run to resume scheduling after an infra or judge issue clears. */
export function ResumeEvaluation<Result>({
  endpoint,
  onResumed,
}: {
  endpoint: string;
  onResumed(result: Result): void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string>();
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            onResumed(await evaluationRequest<Result>(endpoint, {}));
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Could not resume the run.");
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Resuming…" : "Resume Run"}
      </Button>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </span>
  );
}
