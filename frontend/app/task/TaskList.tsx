import { GitPullRequest, Layers, NotebookPen } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { TaskItem } from "../../shared/api/client";
import { cn } from "../../shared/ui/cn";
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
  return (
    <TaskTable
      tasks={tasks}
      back={back}
      selected={selected}
      busy={busy}
      onSelect={onSelect}
      href={(task) => (pages ? taskPagePath(pages, task) : taskPath(fullName, task))}
      actions={(task, disabled) => (
        <TaskRowActions task={task} disabled={disabled} onDelete={() => onDelete(task)} />
      )}
    />
  );
}

type ListTask = Pick<
  TaskItem,
  | "taskId"
  | "runId"
  | "state"
  | "sourcePr"
  | "title"
  | "sourcePrs"
  | "reasonSummary"
  | "round"
  | "startedBy"
> &
  Partial<Pick<TaskItem, "pipelineStatus" | "stage" | "difficulty">>;

export function TaskTable<T extends ListTask>({
  tasks,
  back,
  selected,
  busy,
  onSelect,
  href,
  actions,
  heading,
  subtitle,
  metric,
  name,
}: {
  tasks: T[];
  back: string;
  selected: ReadonlySet<string>;
  busy: boolean;
  onSelect: (task: T, checked: boolean) => void;
  href: (task: T) => string;
  actions: (task: T, disabled: boolean, linkState: ReturnType<typeof queueState>) => ReactNode;
  heading?: string;
  subtitle?: (task: T) => string;
  metric?: (task: T) => string;
  name?: (task: T) => string;
}) {
  const linkState = queueState(tasks, back, "Dataset");
  // A run ID only helps tell two tasks of the same title apart.
  const titles = new Set<string>();
  const repeated = new Set<string>();
  for (const { title } of tasks) {
    if (!title) continue;
    if (titles.has(title)) repeated.add(title);
    titles.add(title);
  }
  return (
    <div>
      <TaskListHeader heading={heading ?? "Difficulty"} />
      <ul className="list-none divide-y divide-border" aria-label="Dataset Tasks">
        {tasks.map((task) => {
          // A written title says what the task does; its ID is only that title slugged.
          const titled = name ? undefined : task.title;
          const title = name?.(task) ?? titled ?? task.taskId;
          const detail = subtitle?.(task) ?? task.runId;
          const showDetail = !titled || !!subtitle || repeated.has(titled);
          const disabled = busy || task.pipelineStatus === "in_progress";
          return (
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
                aria-label={`Select ${title} from ${detail}`}
                checked={selected.has(taskKey(task))}
                disabled={disabled}
                onChange={(event) => onSelect(task, event.target.checked)}
              />
              <Link
                className={cn(taskDetailsLayout, "py-3 text-foreground outline-offset-4")}
                to={href(task)}
                state={linkState}
              >
                <span className="flex min-w-0 flex-col gap-1">
                  <span
                    className={cn(
                      "line-clamp-2 text-sm leading-6 font-medium wrap-anywhere md:line-clamp-1",
                      !titled && "font-mono",
                    )}
                    title={title}
                  >
                    {title}
                  </span>
                  {(task.sourcePr || showDetail) && (
                    <span
                      className={cn(
                        "flex min-w-0 items-center gap-2 text-xs leading-5 text-muted-foreground",
                        !showDetail && "xl:hidden",
                      )}
                    >
                      {task.sourcePr ? (
                        <span className="shrink-0 font-mono xl:hidden">
                          PR #{task.sourcePr}
                          {showDetail && <span className="ml-2 text-input">/</span>}
                        </span>
                      ) : null}
                      {showDetail && (
                        <span className="truncate font-mono" title={detail}>
                          {detail}
                        </span>
                      )}
                    </span>
                  )}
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
                  <DifficultyStamp difficulty={metric?.(task) ?? task.difficulty ?? "—"} />
                  <StateStamp state={task.state} />
                </span>
              </Link>
              {actions(task, disabled, linkState)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function TaskListHeader({ heading = "Difficulty" }: { heading?: string }) {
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
        <span>{heading}</span>
        <span>Status</span>
      </div>
      <span />
    </div>
  );
}
