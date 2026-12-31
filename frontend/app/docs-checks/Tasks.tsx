import { useEffect, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { fetchTasks, type TaskItem } from "../../shared/api/client";
import { EmptyState, Notice, PageHeader } from "../../shared/ui/ui";
import { ActiveBatches } from "../batches/ActiveBatches";
import { HistoryLink } from "../batches/BatchHistory";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AddTasksLink } from "../generation/AddTasksLink";
import { GhostTasks } from "../primitives/ghosts";
import { useOrg } from "../shell/SiteLayout";
import { ReviewTaskList } from "../task/ReviewTaskList";
import { FILTERS, type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { datasetExists } from "./check";
import { GenerateDocsBatch } from "./GenerateDocsBatch";

export function useDocsTasks(org: string, dataset: string) {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [exists, setExists] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const { pathname } = useLocation();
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
  }, [org, dataset, revision, pathname]);
  return {
    tasks,
    exists,
    error,
    loaded,
    reload: () => {
      setLoaded(false);
      setRevision((n) => n + 1);
    },
  };
}

export function Tasks({ data }: { data: ReturnType<typeof useDocsTasks> }) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const { org } = useOrg();
  const [deleting, setDeleting] = useState(false);
  const [actionsTarget, setActionsTarget] = useState<HTMLDivElement | null>(null);
  const { pages, repo } = useEvaluationScope();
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
  return (
    <>
      <PageHeader title="Dataset" description="Approve tasks to use them in documentation reviews.">
        <AddTasksLink
          pages={pages}
          custom
          variant="secondary"
          disabled={deleting}
          search={location.search}
        />
        <GenerateDocsBatch disabled={deleting} />
        <HistoryLink to={{ pathname: `${pages}/batches`, search: location.search }} />
      </PageHeader>
      <ActiveBatches />
      {data.error && <Notice className="mb-4">{data.error}</Notice>}
      <section className="panel overflow-clip" aria-label="Dataset">
        <TaskFilters
          counts={data.loaded ? counts : null}
          filter={filter}
          onFilter={(f) => update("state", f)}
          query={query}
          onQuery={(q) => update("q", q)}
          disabled={deleting || !data.loaded}
          actions={
            <div
              ref={setActionsTarget}
              className="flex items-center gap-2 border-t border-border px-4 py-3 empty:hidden"
            />
          }
        />
        {!data.loaded && !data.error && <TaskListSkeleton />}
        {data.loaded && !visible.length && (
          <EmptyState
            className="border-0 bg-transparent shadow-none"
            title={data.tasks.length ? "No Matching Tasks" : "No Tasks Yet"}
            visual={<GhostTasks />}
          >
            {data.tasks.length
              ? "Try a different filter."
              : "Generate a batch to discover tasks or add a custom task. Open History to check progress."}
          </EmptyState>
        )}
        <ReviewTaskList
          actionsTarget={actionsTarget}
          org={org.login}
          fullName={repo ?? ""}
          pages={pages}
          visible={visible}
          back={location.pathname + location.search}
          selectionScope={`${filter}/${query}`}
          onDeleting={setDeleting}
          onDeleted={data.reload}
        />
        {data.loaded && (
          <p
            className="border-t border-border px-4 py-3 text-xs tabular-nums text-muted-foreground"
            role="status"
          >
            {visible.length !== counts.all && `${visible.length} of `}
            {counts.all} {counts.all === 1 ? "Task" : "Tasks"}
          </p>
        )}
      </section>
    </>
  );
}
