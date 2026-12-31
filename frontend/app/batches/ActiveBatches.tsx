import { ArrowRight } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Button, buttonStyles, Notice } from "../../shared/ui/ui";
import { useBatches } from "./BatchProvider";
import { BatchState, batchName } from "./presentation";

/** Keep generation visible without replacing the Dataset with a second batch history. */
export function ActiveBatches() {
  const { source, batches, error, refreshing, refresh } = useBatches();
  const { search } = useLocation();
  const active = batches?.filter((batch) => batch.active);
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
          {active.map(({ id, error: failure, view }) => (
            <li
              key={id}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" role="status">
                <span className="font-mono text-xs">{batchName(id)}</span>
                {failure ? (
                  <span className="text-xs text-destructive">Status Unavailable</span>
                ) : (
                  <>
                    <BatchState phase={view.phase} label={view.phaseLabel} />
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {view.summary.join(" · ")}
                    </span>
                  </>
                )}
              </div>
              <Link className={buttonStyles.ghost} to={{ pathname: source.batch(id), search }}>
                View Progress<span className="sr-only">: {batchName(id)}</span>
                <ArrowRight aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
