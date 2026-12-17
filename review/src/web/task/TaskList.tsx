import { GitPullRequest, Layers, NotebookPen } from "lucide-react";
import { Link } from "react-router";
import type { TaskItem } from "../api";
import { cn } from "../primitives/cn";
import { queueState, taskPagePath, taskPath } from "./review-queue";
import { DifficultyStamp, StateStamp } from "./state";
import { TaskRowActions } from "./TaskRowActions";
import { taskKey } from "./task-deletion";
import { taskDetailsLayout, taskRowLayout } from "./task-list-layout";

export function TaskList({
  fullName,
  pages,
  tasks,
  selected,
  busy,
  onSelect,
  onDelete,
  back,
}: {
  fullName: string;
  pages?: string;
  tasks: TaskItem[];
  /** Where a task page returns to; its previous and next tasks follow this list's order. */
  back: string;
  selected: ReadonlySet<string>;
  busy: boolean;
  onSelect: (task: TaskItem, checked: boolean) => void;
  onDelete: (task: TaskItem) => void;
}) {
  const linkState = queueState(tasks, back, "Dataset");
  return (
    <div>
      <TaskListHeader />
      <ul className="list-none divide-y divide-border" aria-label="Dataset Tasks">
        {tasks.map((task) => (
          <li
            key={taskKey(task)}
            data-selected={selected.has(taskKey(task))}
            className={cn(
              taskRowLayout,
              "group border-border transition-colors hover:bg-accent data-[selected=true]:bg-accent",
            )}
          >
            <input
              type="checkbox"
              className="size-4 accent-foreground"
              aria-label={`Select ${task.taskId} from ${task.runId}`}
              checked={selected.has(taskKey(task))}
              disabled={busy || task.pipelineStatus === "in_progress"}
              onChange={(event) => onSelect(task, event.target.checked)}
            />
            <Link
              className={cn(taskDetailsLayout, "py-3 text-foreground outline-offset-4")}
              to={pages ? taskPagePath(pages, task) : taskPath(fullName, task)}
              state={linkState}
            >
              <span className="flex min-w-0 flex-col gap-1">
                <span
                  className="line-clamp-2 font-mono text-sm leading-6 font-medium wrap-anywhere md:line-clamp-1"
                  title={task.taskId}
                >
                  {task.taskId}
                </span>
                <span className="flex min-w-0 items-center gap-2 text-xs leading-5 text-muted-foreground">
                  {task.sourcePr ? (
                    <span className="shrink-0 font-mono xl:hidden">
                      PR #{task.sourcePr}
                      <span className="ml-2 text-input">/</span>
                    </span>
                  ) : task.title ? (
                    <span className="min-w-0 truncate xl:hidden" title={task.title}>
                      {task.title}
                      <span className="ml-2 text-input">/</span>
                    </span>
                  ) : null}
                  <span className="truncate font-mono" title={task.runId}>
                    {task.runId}
                  </span>
                </span>
                {task.state === "in_progress" ? (
                  <span className="truncate text-xs leading-5 text-muted-foreground">
                    {task.stage}
                    {task.round ? ` · round ${task.round}` : ""}
                    {task.startedBy ? ` · started by ${task.startedBy}` : ""}
                  </span>
                ) : task.reasonSummary && task.state !== "accepted" ? (
                  <span
                    className="truncate text-xs leading-5 text-muted-foreground"
                    title={task.reasonSummary}
                  >
                    {task.reasonSummary}
                  </span>
                ) : null}
              </span>
              <span className="hidden items-center gap-1.5 font-mono text-xs text-muted-foreground xl:flex">
                {task.sourcePr ? (
                  <>
                    <GitPullRequest className="size-3.5" aria-hidden="true" />#{task.sourcePr}
                  </>
                ) : task.sourcePrs?.length ? (
                  <span
                    className="flex min-w-0 items-center gap-1.5"
                    title={`${task.title ?? "Feature"}: ${task.sourcePrs.map((pr) => `#${pr}`).join(", ")}`}
                  >
                    <Layers className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate font-sans">
                      Feature · {task.sourcePrs.length} PR{task.sourcePrs.length === 1 ? "" : "s"}
                    </span>
                  </span>
                ) : task.title ? (
                  <span className="flex min-w-0 items-center gap-1.5" title={task.title}>
                    <NotebookPen className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate font-sans">Custom Task</span>
                  </span>
                ) : (
                  "—"
                )}
              </span>
              <span className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-x-3 md:contents">
                <DifficultyStamp difficulty={task.difficulty} />
                <StateStamp state={task.state} />
              </span>
            </Link>
            <TaskRowActions
              task={task}
              disabled={busy || task.pipelineStatus === "in_progress"}
              onDelete={() => onDelete(task)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TaskListHeader() {
  return (
    <div
      className={cn(
        taskRowLayout,
        "hidden border-b border-border bg-muted py-2.5 text-xs font-medium text-faint md:grid",
      )}
      aria-hidden="true"
    >
      <span />
      <div className={taskDetailsLayout}>
        <span>Task</span>
        <span className="hidden xl:block">Source</span>
        <span>Difficulty</span>
        <span>Status</span>
      </div>
      <span />
    </div>
  );
}
