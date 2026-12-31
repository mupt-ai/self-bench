import { ArrowLeft } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../../shared/ui/ui";
import { GhostBatches } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { BatchHistory, BatchRow } from "./BatchHistory";
import { useBatches } from "./BatchProvider";
import { BatchState } from "./presentation";

/** Every batch a benchmark has had, newest first. */
export function BatchHistoryPage() {
  const { source, batches, error, refreshing, refresh } = useBatches();
  const { search } = useLocation();
  useDocumentTitle(`History · ${source.label} · SelfBench`);
  return (
    <PageContent>
      <Link
        to={{ pathname: source.dataset, search }}
        className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Back to Dataset
      </Link>
      <PageHeader title="History" description="Track task generation and revisit past batches." />
      {error && (
        <Notice className="mb-4">
          {error}
          <Button disabled={refreshing} onClick={refresh}>
            Try Again
          </Button>
        </Notice>
      )}
      {!batches && !error && <ListSkeleton label="Loading History" />}
      {batches?.length === 0 && (
        <EmptyState title="No Batches Yet" visual={<GhostBatches />}>
          {source.emptyHistory}
        </EmptyState>
      )}
      {!!batches?.length && (
        <BatchHistory>
          {batches.map(({ id, startedAt, error: failure, loaded, view }) => (
            <BatchRow
              key={id}
              id={id}
              to={`${source.batch(id)}${search}`}
              date={startedAt}
              detail={view.detail}
              status={
                failure ? (
                  <span className="text-xs text-destructive">Status Unavailable</span>
                ) : (
                  <BatchState phase={view.phase} label={view.phaseLabel} />
                )
              }
              progress={loaded ? view.summary.join(" / ") : "—"}
            />
          ))}
        </BatchHistory>
      )}
    </PageContent>
  );
}
