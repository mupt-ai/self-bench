import { useLocation, useSearchParams } from "react-router";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AddTasksLink } from "../generation/AddTasksLink";
import { Button, EmptyState, Notice, PageContent, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { AddReviewPrSheet } from "./AddReviewPrSheet";
import { CaseRow } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { RegressionStatus } from "./RegressionStatus";

const filters: Filter[] = ["all", "needs_review", "accepted", "rejected"];
export function CodeReviewDatasetPage({ adding = false }: { adding?: boolean }) {
  const { label, pages } = useEvaluationScope();
  const { base, data, setData, error, busy, act } = useCodeReview();
  useDocumentTitle(`${adding ? "Add PRs" : "Dataset"} · ${label} · Code Review · SelfBench`);
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const filter = filters.find((f) => f === params.get("state")) ?? "all";
  const query = params.get("q") ?? "";
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true, state });
  }
  const cases = data?.cases ?? [];
  const counts = { all: cases.length, needs_review: 0, accepted: 0, rejected: 0 };
  for (const entry of cases) counts[entry.state]++;
  const visible = cases.filter(
    (c) =>
      (filter === "all" || filter === c.state) &&
      `PR #${c.pullNumber} ${c.bugs.map((b) => b.path).join(" ")}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <PageContent>
      <PageHeader
        title="Dataset"
        className="max-sm:flex-col max-sm:items-start"
        description="Bugs this repository shipped or caught in review, for a reviewer to find again."
      >
        <AddTasksLink
          pages={pages}
          custom={false}
          search={params.size ? `?${params}` : ""}
          disabled={!!busy}
        />
      </PageHeader>
      {error && data && !adding && <Notice className="mb-4">{error}</Notice>}
      {typeof state?.report === "string" && (
        <p role="status" className="mb-4 whitespace-pre-wrap text-sm text-muted-foreground">
          {state.report}
        </p>
      )}
      {!adding && <RegressionStatus base={base} setData={setData} />}
      <section className="panel overflow-clip" aria-label="Dataset">
        <TaskFilters
          filters={filters}
          counts={data ? counts : null}
          filter={filter}
          onFilter={(f) => update("state", f)}
          query={query}
          onQuery={(q) => update("q", q)}
          disabled={!data}
        />
        {!data && !error && <TaskListSkeleton />}
        {!data && error && (
          <EmptyState
            title="Could Not Load Tasks"
            action={<Button onClick={() => window.location.reload()}>Try Again</Button>}
          >
            {error}
          </EmptyState>
        )}
        {data && (
          <>
            {visible.length ? (
              <ul>
                {visible.map((entry) => (
                  <li key={entry.id} className="border-t border-border first:border-t-0">
                    <CaseRow
                      entry={entry}
                      base={base}
                      busy={!!busy}
                      onDecide={(decision) =>
                        act(decision, {
                          caseId: entry.id,
                          revision: decision === "approve" ? entry.revision : undefined,
                        })
                      }
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                className="border-0 bg-transparent shadow-none"
                title={cases.length ? "No Matching Tasks" : "No Tasks Yet"}
              >
                {cases.length
                  ? "Try another search or status."
                  : "Add merged pull requests, then approve the cases to review."}
              </EmptyState>
            )}
            <p
              role="status"
              className="border-t border-border px-4 py-3 text-xs tabular-nums text-muted-foreground"
            >
              {visible.length !== cases.length && `${visible.length} of `}
              {cases.length} Tasks
            </p>
          </>
        )}
      </section>
      {adding && <AddReviewPrSheet />}
    </PageContent>
  );
}
