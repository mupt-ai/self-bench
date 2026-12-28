import { ArrowRight } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Button, buttonStyles, Notice } from "../../shared/ui/ui";
import { useBatches } from "./BatchProvider";
import { batchIsTerminal } from "./batch-api";
import { BatchState, batchName, batchPath } from "./presentation";

/** Keep generation visible without replacing the Dataset with a second batch history. */
export function ActiveBatches() {
  const { repoId, runs, statuses, errors, error, refreshing, refresh } = useBatches();
  const { search } = useLocation();
  const active = runs?.filter(({ runId }) => {
    const status = statuses[runId];
    return status ? !batchIsTerminal(status.phase) : !!errors[runId];
  });
  return (
    <>
      {error && (
        <Notice className="mb-3">
          Could not refresh batch progress.
          <Button size="small" disabled={refreshing} onClick={refresh}>
            Try Again
          </Button>
        </Notice>
      )}
      {!!active?.length && (
        <ul className="panel mb-4 divide-y divide-border" aria-label="Active Batches">
          {active.map(({ runId }) => {
            const status = statuses[runId];
            return (
              <li
                key={runId}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" role="status">
                  <span className="font-mono text-xs">{batchName(runId)}</span>
                  {errors[runId] ? (
                    <span className="text-xs text-destructive">Status Unavailable</span>
                  ) : (
                    <>
                      <BatchState phase={status.phase} />
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {status.discovered ?? "—"} Discovered · {status.accepted ?? "—"} Verified
                      </span>
                    </>
                  )}
                </div>
                <Link
                  className={buttonStyles.ghost}
                  to={{ pathname: batchPath(repoId.fullName, runId), search }}
                >
                  View Progress<span className="sr-only">: {batchName(runId)}</span>
                  <ArrowRight aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
