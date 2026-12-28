import { ArrowLeft } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../../shared/ui/ui";
import { repoPagePath } from "../paths";
import { GhostBatches } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { BatchHistory, BatchRow } from "./BatchHistory";
import { useBatches } from "./BatchProvider";
import { BatchState, batchPath } from "./presentation";

export function BatchHistoryPage() {
  const { repoId, runs, statuses, errors, error, refreshing, refresh } = useBatches();
  const { search } = useLocation();
  useDocumentTitle(`Batch History · ${repoId.fullName} · SelfBench`);
  return (
    <PageContent>
      <Link
        to={{ pathname: repoPagePath(repoId.fullName), search }}
        className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Back to Dataset
      </Link>
      <PageHeader
        title="Batch History"
        description="Track task generation and revisit past batches."
      />
      {error && (
        <Notice className="mb-4">
          {error}
          <Button disabled={refreshing} onClick={refresh}>
            Try Again
          </Button>
        </Notice>
      )}
      {!runs && !error && <ListSkeleton label="Loading Batch History" />}
      {runs?.length === 0 && (
        <EmptyState title="No Batches Yet" visual={<GhostBatches />}>
          Generate a batch to create tasks from repository changes.
        </EmptyState>
      )}
      {!!runs?.length && (
        <BatchHistory>
          {runs.map((run) => {
            const status = statuses[run.runId];
            return (
              <BatchRow
                key={run.runId}
                id={run.runId}
                to={`${batchPath(repoId.fullName, run.runId)}${search}`}
                date={run.attachedAt}
                detail={run.attachedBy}
                status={
                  errors[run.runId] ? (
                    <span className="text-xs text-destructive">Status Unavailable</span>
                  ) : (
                    <BatchState phase={status?.phase} />
                  )
                }
                progress={
                  status ? (
                    <>
                      <span>{status.discovered ?? "—"} Discovered</span>
                      <span className="mx-2 text-muted-foreground">/</span>
                      <span>{status.accepted ?? "—"} Verified</span>
                    </>
                  ) : (
                    "—"
                  )
                }
              />
            );
          })}
        </BatchHistory>
      )}
    </PageContent>
  );
}
