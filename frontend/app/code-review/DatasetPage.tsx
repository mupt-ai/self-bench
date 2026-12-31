import { useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Button, buttonStyles, EmptyState, Notice, PageContent } from "../../shared/ui/ui";
import { ActiveBatches } from "../batches/ActiveBatches";
import { HistoryLink } from "../batches/BatchHistory";
import { useBatches } from "../batches/BatchProvider";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { DropdownMenuItem } from "../primitives/dropdown-menu";
import { useDocumentTitle } from "../session";
import { DatasetHeader } from "../task/DatasetHeader";
import { queueState } from "../task/review-queue";
import { type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskTable } from "../task/TaskList";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { TaskRowActions } from "../task/TaskRowActions";
import { taskKey } from "../task/task-deletion";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { GenerateReviewBatch } from "./GenerateReviewBatch";
import { isCurrentReview } from "./protocol";

const filters: Filter[] = ["all", "needs_review", "accepted", "rejected"];
export function CodeReviewDatasetPage() {
  const { label, pages } = useEvaluationScope();
  const { base, repository, data, error, busy, act } = useCodeReview();
  const batches = useBatches();
  useDocumentTitle(`Dataset · ${label} · Code Review · SelfBench`);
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
  const cases = data?.cases.filter(isCurrentReview) ?? [];
  const archived = data?.cases.filter((c) => !isCurrentReview(c)) ?? [];
  const counts = { all: cases.length, needs_review: 0, accepted: 0, rejected: 0 };
  for (const entry of cases) counts[entry.state]++;
  const visible = cases.filter(
    (c) =>
      (filter === "all" || filter === c.state) &&
      `PR #${c.pullNumber} ${c.headSha} ${c.bugs.map((b) => b.path).join(" ")}`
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
      <DatasetHeader repo={repository}>
        <GenerateReviewBatch
          base={base}
          blocked={
            batches.batches?.some((batch) => batch.active)
              ? "A batch for this repository is still running."
              : undefined
          }
          onStarted={batches.refresh}
        />
        <HistoryLink to={{ pathname: batches.source.history, search }} />
      </DatasetHeader>
      <ActiveBatches />
      {error && data && <Notice className="mb-4">{error}</Notice>}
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
                subtitle={({ entry }) => `PR #${entry.pullNumber}`}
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
                    {row.state !== "accepted" && (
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
                  : "Generate a batch, then approve the tasks you want to run."}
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
      {archived.length > 0 && (
        <details className="panel mt-4 text-sm">
          <summary className="cursor-pointer px-4 py-3 font-medium">
            Archived Tasks ({archived.length})
          </summary>
          <ul className="divide-y divide-border border-t border-border">
            {archived.map((entry) => (
              <li key={entry.id} className="px-4 py-2.5">
                <Link
                  className="wrap-anywhere hover:underline"
                  to={`${pages}/tasks/${entry.id}${search}`}
                >
                  {caseLabel(entry)}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
    </PageContent>
  );
}
