import { ArrowLeft } from "lucide-react";
import { Fragment } from "react";
import { Link, useLocation, useParams } from "react-router";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../../shared/ui/ui";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { BatchProgress } from "./BatchProgress";
import { useBatches } from "./BatchProvider";
import { BatchTasks } from "./BatchTasks";
import { BatchState, batchDate, batchName } from "./presentation";

/** One batch, of any benchmark: its state, progress, how it found its candidates, and its tasks. */
export function BatchPage() {
  const { batchId = "" } = useParams();
  const { search, state } = useLocation();
  const { source, batches, error, refreshing, refresh } = useBatches();
  const batch = batches?.find((item) => item.id === batchId);
  const view = batch?.view;
  useDocumentTitle(`${batchName(batchId)} · ${source.label} · SelfBench`);
  return (
    <PageContent>
      <Link
        to={{ pathname: source.history, search }}
        className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Back to History
      </Link>
      <PageHeader
        title={
          <span className="inline-flex flex-wrap items-center gap-3">
            <span className="font-mono font-medium">{batchName(batchId)}</span>
            {batch?.loaded && <BatchState phase={view?.phase} label={view?.phaseLabel} />}
          </span>
        }
        description={
          batch ? (
            <span className="wrap-anywhere">
              <time dateTime={batch.startedAt}>{batchDate(batch.startedAt)}</time>
              {view?.description && <> · {view.description}</>}
            </span>
          ) : undefined
        }
      >
        {view?.actions && (
          <div key={batchId} className="flex items-center gap-3">
            {view.actions}
          </div>
        )}
      </PageHeader>
      {!batch?.loaded && state?.batchStartWarning && (
        <Notice tone="info" className="mb-4">
          {state.batchStartWarning}
        </Notice>
      )}
      {(error || batch?.error) && (
        <Notice className="mb-4">
          <span>
            {batch?.loaded ? "Status could not be refreshed. Showing the last update. " : ""}
            {error || batch?.error}
          </span>
          <Button disabled={refreshing} onClick={refresh}>
            Try Again
          </Button>
        </Notice>
      )}
      {!batch && !error && (batches === null || refreshing) && (
        <ListSkeleton label="Loading Batch" />
      )}
      {!batch && batches !== null && !refreshing && !error && (
        <EmptyState title="Batch Not Found">This batch is not in this repository.</EmptyState>
      )}
      {batch && !batch.loaded && !batch.error && <ListSkeleton label="Loading Batch Status" />}
      {batch?.loaded && view && (
        // Keyed by the batch, so nothing a person chose on one batch carries over to the next.
        <Fragment key={batchId}>
          {view.notices}
          {view.progress && <BatchProgress {...view.progress} />}
          {view.sections}
          {view.tasks && <BatchTasks tasks={view.tasks} dataset={source.dataset} />}
        </Fragment>
      )}
    </PageContent>
  );
}
