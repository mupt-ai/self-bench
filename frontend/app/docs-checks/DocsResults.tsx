import { ArrowLeft, History } from "lucide-react";
import { useMemo } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import { cn } from "../../shared/ui/cn";
import { buttonStyles, EmptyState, Notice, PageContent, PageHeader } from "../../shared/ui/ui";
import { ChartPreview } from "../evaluation/ChartPreview";
import { CustomerExportButton } from "../evaluation/CustomerExportDialog";
import { ModelSummaries } from "../evaluation/ModelSummaries";
import { useRepoRuns } from "../evaluation/RepoRuns";
import { ResultsTable } from "../evaluation/ResultsTable";
import { TRIAL_PARAM } from "../evaluation/results-view";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { DocsComparison } from "./DocsComparison";
import { useDocsData } from "./DocsLayout";

export function DocsResults() {
  const data = useDocsData();
  const { pages, label } = useEvaluationScope();
  const { url, runs, credentials, accepted, loading, error, update, refresh } = useRepoRuns();
  const [search] = useSearchParams();
  const history = search.get("view") === "runs";
  const title = history ? "Run History" : "Results";
  useDocumentTitle(`${title} · ${label}`);
  const titles = useMemo(
    () =>
      new Map(
        data.tasks.flatMap((task) =>
          task.title ? [[evaluationTaskKey(task.runId, task.taskId), task.title]] : [],
        ),
      ),
    [data.tasks],
  );
  // Keep existing run, trial, and audit links working. The run table can consume its own
  // parameters without closing Run History because the view has its own parameter.
  if (!history && ["run", TRIAL_PARAM, "audit"].some((param) => search.has(param))) {
    const next = new URLSearchParams(search);
    next.set("view", "runs");
    return <Navigate to={{ search: `?${next}` }} replace />;
  }
  const check = search.get("check");
  const comparisonSearch = new URLSearchParams(check ? { check } : {});
  const historySearch = new URLSearchParams(comparisonSearch);
  historySearch.set("view", "runs");
  return (
    <PageContent>
      <PageHeader title={title}>
        {history ? (
          <Link
            className={cn(buttonStyles.secondary, "h-8 px-3 text-[13px]")}
            to={{ search: `?${comparisonSearch}` }}
          >
            <ArrowLeft aria-hidden="true" /> Comparison
          </Link>
        ) : runs.length > 0 ? (
          <>
            <Link
              className={cn(buttonStyles.ghost, "h-8 px-3 text-[13px]")}
              to={{ search: `?${historySearch}` }}
            >
              <History aria-hidden="true" /> Run History
            </Link>
            <Link className={cn(buttonStyles.primary, "h-8 px-3 text-[13px]")} to={`${pages}/run`}>
              Run Check
            </Link>
          </>
        ) : null}
      </PageHeader>
      {data.error && !data.exists ? (
        <Notice>{data.error}</Notice>
      ) : !data.loaded ? (
        <ListSkeleton label="Loading Results" />
      ) : !data.exists ? (
        <EmptyState
          title="No Checks Yet"
          action={
            <Link className={buttonStyles.primary} to={`${pages}/add-task`}>
              Add Custom Task
            </Link>
          }
        >
          Create a task before running your first documentation check.
        </EmptyState>
      ) : (
        <>
          {error && <Notice className="mb-4">{error}</Notice>}
          {!runs.length ? (
            loading && !error ? (
              <ListSkeleton label="Loading Results" />
            ) : !error && check && !history ? (
              <EmptyState title="Check Not Available Yet">
                Results will appear here when the check starts.
              </EmptyState>
            ) : !error ? (
              <EmptyState
                title="No Checks Yet"
                action={
                  <Link className={buttonStyles.primary} to={`${pages}/run`}>
                    Run Check
                  </Link>
                }
              >
                Run a documentation check to compare how models perform with different snapshots of
                your docs.
              </EmptyState>
            ) : null
          ) : history ? (
            <>
              <div className="mb-4 flex flex-wrap gap-2">
                <ChartPreview pages={pages} variant="button" />
                <ModelSummaries />
                <CustomerExportButton url={url} runs={runs} />
              </div>
              <ResultsTable
                key={url}
                runs={runs}
                credentials={credentials}
                {...(accepted ? { accepted } : {})}
                baseUrl={url}
                pages={pages}
                onChanged={update}
                onRetryStarted={refresh}
              />
            </>
          ) : (
            <DocsComparison pages={pages} runs={runs} titles={titles} />
          )}
        </>
      )}
    </PageContent>
  );
}
