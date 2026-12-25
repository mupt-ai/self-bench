import { useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AddTasksLink } from "../generation/AddTasksLink";
import { DropdownMenuItem } from "../primitives/dropdown-menu";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { queueState } from "../task/review-queue";
import { type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskTable } from "../task/TaskList";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { TaskRowActions } from "../task/TaskRowActions";
import { taskKey } from "../task/task-deletion";
import { AddReviewPrSheet } from "./AddReviewPrSheet";
import { caseLabel, SOURCES } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { RegressionStatus } from "./RegressionStatus";

const filters: Filter[] = ["all", "needs_review", "accepted", "rejected"];
export function CodeReviewDatasetPage({ adding = false }: { adding?: boolean }) {
  const { label, pages } = useEvaluationScope();
  const { data, error, busy, base, act } = useCodeReview();
  useDocumentTitle(`${adding ? "Add PRs" : "Dataset"} · ${label} · Code Review · SelfBench`);
  const [params, setParams] = useSearchParams();
  const { state, search } = useLocation();
  const filter = filters.find((f) => f === params.get("state")) ?? "all";
  const query = params.get("q") ?? "";
  function update(key: string, value: string) {
    setSelected(new Set());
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
      `PR #${c.pullNumber} ${SOURCES[c.source]} ${c.headSha} ${c.bugs.map((b) => b.path).join(" ")}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const rows = visible.map((entry) => ({
    entry,
    taskId: entry.id,
    runId: entry.headSha,
    sourcePr: entry.pullNumber,
    state: entry.state,
  }));
  const [selected, setSelected] = useState(new Set<string>());
  const picked = rows.filter((row) => selected.has(taskKey(row)));
  const href = (row: (typeof rows)[number]) => `${pages}/tasks/${row.taskId}${search}`;
  const back = pages + search;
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
      {!adding && <RegressionStatus />}
      <section className="panel overflow-clip" aria-label="Dataset">
        <TaskFilters
          filters={filters}
          counts={data ? counts : null}
          filter={filter}
          onFilter={(f) => update("state", f)}
          query={query}
          onQuery={(q) => update("q", q)}
          disabled={!data}
          actions={
            picked.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
                <span className="mr-auto text-xs tabular-nums text-muted-foreground">
                  {picked.length} Selected
                </span>
                <Button
                  size="small"
                  variant="ghost"
                  aria-label="Clear Selection"
                  onClick={() => setSelected(new Set())}
                >
                  Clear
                </Button>
                <Link
                  className={buttonStyles.secondary}
                  to={href(picked[0])}
                  state={queueState(picked, back, "Dataset")}
                >
                  Review Selected
                </Link>
              </div>
            )
          }
        />
        {!data && !error && <TaskListSkeleton heading="Bugs" />}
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
              <TaskTable
                tasks={rows}
                back={back}
                selected={selected}
                busy={!!busy}
                href={href}
                name={({ entry }) => entry.bugs[0]?.path ?? caseLabel(entry)}
                subtitle={({ entry }) => `${SOURCES[entry.source]} · ${entry.headSha.slice(0, 8)}`}
                heading="Bugs"
                metric={({ entry }) =>
                  `${entry.bugs.length} ${entry.bugs.length === 1 ? "Bug" : "Bugs"}`
                }
                onSelect={(row, checked) =>
                  setSelected((current) => {
                    const next = new Set(current);
                    if (checked) next.add(taskKey(row));
                    else next.delete(taskKey(row));
                    return next;
                  })
                }
                actions={(row, disabled, linkState) => (
                  <TaskRowActions disabled={disabled} label={caseLabel(row.entry)}>
                    <DropdownMenuItem asChild>
                      <Link to={href(row)} state={linkState}>
                        View Task
                      </Link>
                    </DropdownMenuItem>
                    {row.state === "accepted" ? (
                      <DropdownMenuItem asChild>
                        <a href={`${base}/${row.taskId}.tar.gz`}>Download Dataset</a>
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        onSelect={() =>
                          void act("approve", { caseId: row.taskId, revision: row.entry.revision })
                        }
                      >
                        Approve
                      </DropdownMenuItem>
                    )}
                    {row.state !== "rejected" && (
                      <DropdownMenuItem onSelect={() => void act("reject", { caseId: row.taskId })}>
                        Reject
                      </DropdownMenuItem>
                    )}
                  </TaskRowActions>
                )}
              />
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
