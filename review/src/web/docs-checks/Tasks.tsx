import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { fetchTasks, type TaskItem } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AddTasksLink } from "../generation/AddTasksLink";
import { GhostTasks } from "../primitives/ghosts";
import { EmptyState, Notice, PageHeader } from "../primitives/ui";
import { queueState, taskPagePath } from "../task/review-queue";
import { DifficultyStamp, StateStamp } from "../task/state";
import { FILTERS, type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { datasetExists } from "./check";
import { SuggestionJobs } from "./Suggestions";

export function useDocsTasks(org: string, dataset: string) {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [exists, setExists] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: recheck the dataset after a task is submitted.
  useEffect(() => {
    let active = true;
    let timer: number;
    let found = false;
    async function refresh() {
      try {
        found ||= await datasetExists(org, dataset);
        if (!active) return;
        const next = found ? await fetchTasks(org, dataset) : [];
        if (!active) return;
        setExists(found);
        setTasks(next);
        setLoaded(true);
        setError("");
        if (next.some((task) => task.state === "in_progress" || task.state === "needs_review"))
          timer = window.setTimeout(refresh, 8000);
      } catch (error) {
        if (!active) return;
        found = false;
        setError((error as Error).message);
        timer = window.setTimeout(refresh, 8000);
      }
    }
    void refresh();
    const recheck = () => setRevision((n) => n + 1);
    window.addEventListener("focus", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      active = false;
      window.clearTimeout(timer);
    };
  }, [org, dataset, revision]);
  return { tasks, exists, error, loaded, reload: () => setRevision((n) => n + 1) };
}

export function Tasks({ data }: { data: ReturnType<typeof useDocsTasks> }) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const { pages } = useEvaluationScope();
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const filter = FILTERS.find((f) => f === params.get("state")) ?? "all";
  const query = params.get("q") ?? "";
  const counts = Object.fromEntries(FILTERS.map((f) => [f, 0])) as Record<Filter, number>;
  const visible = data.tasks.filter((task) => {
    counts.all++;
    counts[task.state]++;
    return (
      (filter === "all" || filter === task.state) &&
      [task.title, task.taskId, task.runId].some((text) =>
        text?.toLowerCase().includes(query.trim().toLowerCase()),
      )
    );
  });
  const state = queueState(visible, location.pathname + location.search, "Dataset");
  const row = "grid items-center gap-x-6 gap-y-1 px-4 md:grid-cols-[minmax(0,1fr)_5rem_7.5rem]";
  return (
    <>
      <PageHeader
        title="Dataset"
        description="Test whether your docs help agents use your tool in another project."
      >
        {(!data.loaded || data.tasks.length > 0) && (
          <AddTasksLink pages={pages} custom label="Add Tasks" search={location.search} />
        )}
      </PageHeader>
      <SuggestionJobs />
      {data.error && <Notice className="mb-4">{data.error}</Notice>}
      {!data.loaded ? (
        !data.error && <TaskListSkeleton />
      ) : !data.tasks.length ? (
        <EmptyState
          title="No Tasks Yet"
          visual={<GhostTasks />}
          action={<AddTasksLink pages={pages} custom label="Add Tasks" search={location.search} />}
        >
          Pick your docs and let an agent suggest tasks, or write your own.
        </EmptyState>
      ) : (
        <section className="panel overflow-clip" aria-label="Dataset">
          <TaskFilters
            counts={counts}
            filter={filter}
            onFilter={(f) => update("state", f)}
            query={query}
            onQuery={(q) => update("q", q)}
            disabled={false}
          />
          <div
            className={`${row} hidden border-b border-border bg-muted py-2.5 text-xs font-medium text-faint md:grid`}
            aria-hidden="true"
          >
            <span>Task</span>
            <span>Difficulty</span>
            <span>Status</span>
          </div>
          <ul className="divide-y divide-border" aria-label="Dataset Tasks">
            {visible.map((task) => (
              <li key={`${task.runId}/${task.taskId}`}>
                <Link
                  className={`${row} py-3 transition-colors hover:bg-accent focus-visible:-outline-offset-2`}
                  to={taskPagePath(pages, task)}
                  state={state}
                >
                  <span className="grid min-w-0 gap-1 wrap-anywhere">
                    <span className="font-mono text-sm font-medium wrap-anywhere">
                      {task.taskId}
                    </span>
                    <span className="text-xs leading-5 text-muted-foreground">
                      {task.title || task.runId}
                    </span>
                  </span>
                  <span className="flex items-center gap-3 md:contents">
                    <DifficultyStamp difficulty={task.difficulty} />
                    <StateStamp state={task.state} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {!visible.length && <p className="p-4 text-muted-foreground">No matching tasks.</p>}
          <p
            className="border-t border-border px-4 py-3 text-xs tabular-nums text-muted-foreground"
            role="status"
          >
            {visible.length !== counts.all && `${visible.length} of `}
            {counts.all} {counts.all === 1 ? "Task" : "Tasks"}
          </p>
        </section>
      )}
    </>
  );
}
