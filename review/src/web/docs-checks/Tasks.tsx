import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { Scope } from "../../../../src/api/docs-checks";
import { fetchTasks, type TaskItem } from "../api";
import { repoPagePath } from "../paths";
import { Button, controlStyles } from "../primitives/ui";
import { addDocsTask, datasetExists } from "./check";

const states = {
  accepted: "Approved",
  needs_review: "Review",
  in_progress: "Generating…",
  cancelled: "Cancelled",
  rejected: "Rejected",
  failed: "Failed",
};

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
}: {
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
  const add = async () => {
    request.current = new AbortController();
    onBusy(true);
    setError("");
    try {
      await addDocsTask(scope, data.exists, description, request.current.signal);
      setDescription("");
      setEditing(false);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      data.reload();
      onBusy(false);
    }
  };
  return (
    <section
      aria-label="Tasks"
      className="min-w-0 divide-y divide-border border border-border bg-card [&>*]:px-4 [&>*]:py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-medium">Tasks</h2>
        {!editing && (
          <Button size="small" disabled={disabled || !data.loaded} onClick={() => setEditing(true)}>
            <Plus className="size-3.5" />
            Add Task
          </Button>
        )}
      </div>
      {data.tasks.map((task) => (
        <div key={`${task.runId}/${task.taskId}`} className="flex items-center gap-2">
          <Link
            className="flex min-w-0 flex-1 items-center justify-between gap-3 hover:text-brand"
            target="_blank"
            rel="noreferrer"
            to={`${repoPagePath(scope.dataset)}/tasks/${task.runId}/${task.taskId}`}
          >
            <span className="min-w-0">{task.title ?? task.taskId}</span>
            <span
              className={`shrink-0 whitespace-nowrap ${task.state === "needs_review" ? "text-brand" : "text-muted-foreground"}`}
            >
              {states[task.state]}
            </span>
          </Link>
        </div>
      ))}
      {!editing && !data.error && !data.tasks.length && (
        <p className="text-muted-foreground">
          {data.loaded ? "No docs tasks yet." : "Loading tasks…"}
        </p>
      )}
      {editing && (
        <div className="space-y-2">
          <textarea
            aria-label="Task Description"
            className={`${controlStyles} h-20 resize-y py-2`}
            value={description}
            maxLength={14000}
            onChange={(e) => setDescription(e.target.value)}
            disabled={disabled}
            placeholder="Use the SDK in a new project to send a message and verify delivery."
          />
          <div className="flex justify-end gap-2">
            <Button
              size="small"
              disabled={disabled}
              onClick={() => {
                setError("");
                setEditing(false);
              }}
            >
              Cancel
            </Button>
            <Button size="small" disabled={disabled || !valid || !description.trim()} onClick={add}>
              Generate Task
            </Button>
          </div>
        </div>
      )}
      {(error || data.error) && (
        <p role="alert" className="text-destructive">
          {error || data.error}
        </p>
      )}
    </section>
  );
}
