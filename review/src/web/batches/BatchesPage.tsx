import { useNavigate } from "react-router";
import { GhostBatches } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { BatchHistory, BatchRow } from "./BatchHistory";
import { useBatches } from "./BatchProvider";
import { GenerateBatch } from "./GenerateBatch";
import { BatchState, batchPath } from "./presentation";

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
        <BatchHistory>
          {runs.map((run) => {
            const status = statuses[run.runId];
            return (
              <BatchRow
                key={run.runId}
                id={run.runId}
                to={batchPath(repoId.fullName, run.runId)}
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
