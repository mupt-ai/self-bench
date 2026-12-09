import { ArrowRight } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { GhostBatches } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useBatches } from "./BatchProvider";
import { GenerateBatch } from "./GenerateBatch";
import { BatchState, batchDate, batchName, batchPath } from "./presentation";

const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 md:grid-cols-[minmax(0,1fr)_10rem_12rem_1rem]";
export function BatchesPage() {
  const { repoId, runs, statuses, errors, error, refreshing, refresh } = useBatches();
  const navigate = useNavigate();
  useDocumentTitle(`Batch Generation · ${repoId.fullName} · SelfBench`);
  return (
    <PageContent>
      <PageHeader
        title="Batch Generation"
        description="Track task generation and revisit past batches."
      >
        <GenerateBatch
          variant="primary"
          repoId={repoId}
          onStarted={(runId, warning) => {
            refresh();
            void navigate(batchPath(repoId.fullName, runId), {
              state: { batchStartWarning: warning },
            });
          }}
        />
      </PageHeader>
      {error && (
        <Notice className="mb-4">
          {error}
          <Button disabled={refreshing} onClick={refresh}>
            Try Again
          </Button>
        </Notice>
      )}
      {!runs && !error && <ListSkeleton label="Loading Batch Generation" />}
      {runs?.length === 0 && (
        <EmptyState title="No Batches Yet" visual={<GhostBatches />}>
          Generate a batch to create tasks from repository changes.
        </EmptyState>
      )}
      {!!runs?.length && (
        <section className="panel" aria-label="Batch History">
          <div
            className={`${columns} border-b border-border bg-muted px-4 py-2.5 text-xs font-medium text-faint max-md:hidden`}
            aria-hidden="true"
          >
            <span>Batch</span>
            <span>Status</span>
            <span>Progress</span>
            <span />
          </div>
          <ul className="divide-y divide-border">
            {runs.map((run) => {
              const status = statuses[run.runId];
              return (
                <li key={run.runId}>
                  <Link
                    to={batchPath(repoId.fullName, run.runId)}
                    className={`${columns} items-center px-4 py-3 hover:bg-accent`}
                  >
                    <span className="min-w-0">
                      <span className="block font-mono text-sm font-medium">
                        {batchName(run.runId)}
                      </span>
                      <span className="mt-1 block truncate text-xs text-muted-foreground">
                        <time dateTime={run.attachedAt}>{batchDate(run.attachedAt)}</time> ·{" "}
                        {run.attachedBy}
                      </span>
                    </span>
                    <span className="max-md:col-start-1 max-md:row-start-2">
                      {errors[run.runId] ? (
                        <span className="text-xs text-destructive">Status Unavailable</span>
                      ) : (
                        <BatchState phase={status?.phase} />
                      )}
                    </span>
                    <span className="text-xs leading-5 text-muted-foreground tabular-nums max-md:col-start-1 max-md:row-start-3">
                      {status ? (
                        <>
                          <span>{status.discovered ?? "—"} Discovered</span>
                          <span className="mx-2 text-muted-foreground">/</span>
                          <span>{status.accepted ?? "—"} Verified</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </span>
                    <ArrowRight
                      className="size-4 text-muted-foreground max-md:col-start-2 max-md:row-start-1"
                      aria-hidden="true"
                    />
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </PageContent>
  );
}
