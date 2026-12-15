import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import type { Scope } from "../../../../src/api/docs-checks";
import { fetchTasks, type TaskItem } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GhostTasks } from "../primitives/ghosts";
import {
  Button,
  controlStyles,
  EmptyState,
  fieldStyles,
  Notice,
  PageHeader,
} from "../primitives/ui";
import { queueState, taskPagePath } from "../task/review-queue";
import { DifficultyStamp, StateStamp } from "../task/state";
import { FILTERS, type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { addDocsTask, datasetExists } from "./check";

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

export function Tasks({
  scope,
  data,
  disabled,
  valid,
  onBusy,
  children,
}: {
  children: React.ReactNode;
  scope: Scope;
  data: ReturnType<typeof useDocsTasks>;
  disabled: boolean;
  valid: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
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
  const add = async () => {
    request.current = new AbortController();
    onBusy(true);
    setError("");
    try {
      await addDocsTask(scope, data.exists, description, request.current.signal);
      if (request.current.signal.aborted) return;
      setDescription("");
      setParams({}, { replace: true });
      setEditing(false);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      data.reload();
      onBusy(false);
    }
  };
  const row = "grid items-center gap-x-6 gap-y-1 px-4 md:grid-cols-[minmax(0,1fr)_5rem_7.5rem]";
  return (
    <>
      <PageHeader
        title={editing ? "Add Task" : "Dataset"}
        description={
          editing
            ? "Describe how someone would use this tool in another project."
            : "Test whether your docs help agents use your tool in another project."
        }
      >
        {!editing && (
          <Button
            variant="primary"
            disabled={disabled || !data.loaded}
            onClick={() => setEditing(true)}
          >
            <Plus aria-hidden="true" />
            Add Task
          </Button>
        )}
      </PageHeader>
      {data.error && <Notice className="mb-4">{data.error}</Notice>}
      {editing ? (
        <section className="panel space-y-5 p-5">
          <label className={fieldStyles}>
            Task Description
            <textarea
              className={`${controlStyles} h-28 resize-y py-2`}
              value={description}
              maxLength={14000}
              onChange={(e) => setDescription(e.target.value)}
              disabled={disabled}
              placeholder="Use the SDK in a new project to send a message and verify delivery."
            />
          </label>
          {children}
          {error && <Notice>{error}</Notice>}
          <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
            <Button
              disabled={disabled}
              onClick={() => {
                setError("");
                setEditing(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={disabled || !valid || !description.trim()}
              onClick={add}
            >
              Generate Task
            </Button>
          </div>
        </section>
      ) : !data.loaded ? (
        !data.error && <TaskListSkeleton />
      ) : !data.tasks.length ? (
        <EmptyState title="No Tasks Yet" visual={<GhostTasks />}>
          Add a task that uses your tool, then review it before running a check.
        </EmptyState>
      ) : (
        <section className="panel overflow-clip" aria-label="Dataset">
          <TaskFilters
            counts={counts}
            filter={filter}
            onFilter={(f) => update("state", f)}
            query={query}
            onQuery={(q) => update("q", q)}
            disabled={disabled}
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
