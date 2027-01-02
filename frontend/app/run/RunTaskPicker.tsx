import { ChevronDown, Database } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import type { EvaluationOptions } from "../../shared/api/evaluation";
import { Button } from "../../shared/ui/ui";
import type { EvaluationScope } from "../evaluation/useEvaluationScope";
import { type AblationPick, RepoAblations } from "./RepoAblations";
import type { RunDraft } from "./RunExecution";

export function usePickedTasks(available: RunDraft["tasks"]) {
  const [keys, setKeys] = useState<Set<string>>();
  const key = ({ runId, taskId }: RunDraft["tasks"][number]) => evaluationTaskKey(runId, taskId);
  return {
    picked: keys ? available.filter((task) => keys.has(key(task))) : available,
    onChange: (tasks: RunDraft["tasks"]) => setKeys(new Set(tasks.map(key))),
  };
}

/**
 * The tasks a batch runs, picked from the scope's dataset: a repository's accepted tasks, or a
 * benchmark's frozen registry tasks. Every task starts picked.
 */
export function RunTaskPicker({
  scope,
  availableTasks,
  picked,
  onChange,
  tasksReady,
  disabled,
  readOnly = false,
  taskLabels,
  ablations,
}: {
  scope: Pick<EvaluationScope, "kind" | "pages" | "repo">;
  availableTasks: EvaluationOptions["tasks"];
  /** The tasks picked so far. */
  picked: RunDraft["tasks"];
  onChange: (tasks: RunDraft["tasks"]) => void;
  tasksReady: boolean;
  disabled: boolean;
  readOnly?: boolean;
  taskLabels?: ReadonlyMap<string, string>;
  /** The repository's repo variants to run the tasks in too; none for a benchmark or a group. */
  ablations?: AblationPick;
}) {
  // A repository's (or group's) tasks are the ones review accepted; a benchmark's are its whole
  // dataset.
  const accepted = scope.kind !== "benchmark";
  const noun = (count: number) => `${accepted ? "Accepted " : ""}${count === 1 ? "Task" : "Tasks"}`;
  const none = accepted ? "No approved tasks are available." : "No tasks are available.";
  const loading = accepted ? "Loading approved tasks…" : "Loading tasks…";
  const difficulty = availableTasks.some((task) => task.difficulty);
  const selected = new Set(picked.map((task) => evaluationTaskKey(task.runId, task.taskId)));
  return (
    <div className="panel mb-5">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 marker:hidden [&::-webkit-details-marker]:hidden">
          <Database className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">
              {picked.length} {noun(picked.length)}
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {availableTasks.length
                ? "Choose which tasks every configuration runs against."
                : tasksReady
                  ? none
                  : loading}
            </span>
          </span>
          <span className="hidden text-xs text-muted-foreground sm:inline">
            {picked.length} of {availableTasks.length} Selected
          </span>
          <ChevronDown
            className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="border-t border-border">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
            <div className="flex gap-2">
              <Button
                type="button"
                size="small"
                disabled={disabled || readOnly}
                onClick={() =>
                  onChange(availableTasks.map(({ runId, taskId }) => ({ runId, taskId })))
                }
              >
                Select All
              </Button>
              <Button
                type="button"
                size="small"
                disabled={disabled || readOnly}
                onClick={() => onChange([])}
              >
                Clear All
              </Button>
            </div>
            {!readOnly && (
              <Link
                className="rounded-sm text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                to={scope.pages}
              >
                Review Dataset →
              </Link>
            )}
          </div>
          {availableTasks.length ? (
            <div className="max-h-72 overflow-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead className="sticky top-0 bg-card text-xs text-faint">
                  <tr>
                    <th scope="col" className="w-12 px-4 py-2.5 font-medium">
                      Include
                    </th>
                    <th scope="col" className="px-4 py-2.5 font-medium">
                      Task
                    </th>
                    {difficulty && (
                      <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">
                        Difficulty
                      </th>
                    )}
                    {!taskLabels && (
                      <th scope="col" className="hidden px-4 py-2.5 font-medium lg:table-cell">
                        Source Run
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {availableTasks.map((task) => {
                    const label = taskLabels?.get(task.taskId) ?? task.taskId;
                    const key = evaluationTaskKey(task.runId, task.taskId);
                    const checked = selected.has(key);
                    return (
                      <tr key={key} className="border-t border-border hover:bg-accent">
                        <td className="px-4 py-3">
                          <input
                            type="checkbox"
                            aria-label={`Select ${label}`}
                            checked={checked}
                            disabled={disabled || readOnly}
                            onChange={() =>
                              onChange(
                                checked
                                  ? picked.filter(
                                      (candidate) =>
                                        evaluationTaskKey(candidate.runId, candidate.taskId) !==
                                        key,
                                    )
                                  : [...picked, { runId: task.runId, taskId: task.taskId }],
                              )
                            }
                            className="size-4 accent-brand"
                          />
                        </td>
                        <td className="px-4 py-3 font-mono text-xs wrap-anywhere">{label}</td>
                        {difficulty && (
                          <td className="hidden px-4 py-3 text-xs text-muted-foreground sm:table-cell">
                            {task.difficulty?.[0]?.toUpperCase()}
                            {task.difficulty?.slice(1)}
                          </td>
                        )}
                        {!taskLabels && (
                          <td className="hidden px-4 py-3 font-mono text-xs text-muted-foreground lg:table-cell">
                            {task.runId}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-4 py-6 text-sm text-muted-foreground">{tasksReady ? none : loading}</p>
          )}
        </div>
      </details>
      {ablations && <RepoAblations {...ablations} disabled={disabled || readOnly} />}
    </div>
  );
}
