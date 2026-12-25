import { isDeepStrictEqual } from "node:util";
import { evaluationTaskKey } from "../../contracts/evaluation.js";
import type { TaskLimitEdits } from "../../contracts/task-limits.js";
import { taskMinutes } from "../../evaluation/batches/task-minutes.js";
import { frozenLimits } from "../../evaluation/task-bundle.js";
import type { EvaluationInput, EvaluationTrial } from "../../evaluation/types.js";
import type { Context } from "./regrade.js";

/**
 * `input` with the tasks of the selected trials swapped for their current versions in the scope,
 * so a re-grade reads the ground truth, judge prompt and verifier as they are now. A task that is
 * unchanged keeps its frozen entry. The trials move to the new version when they finish
 * (gradeTrial), so its results count where the old version's no longer do.
 *
 * A task's entry is shared by every harness's trial of it, so all of them are graded together:
 * `indices` comes back widened to each selected task's trials. A task that can't be graded (a
 * trial unfinished, or the task gone from the scope) is refused when `explicit` (the caller named
 * trials), and otherwise left out.
 */
export async function currentTaskInput(
  input: EvaluationInput,
  trials: readonly EvaluationTrial[],
  indices: readonly number[],
  context: Context,
  explicit: boolean,
): Promise<{ input: EvaluationInput; indices: number[] } | { error: string }> {
  if (!context.dataset)
    return { error: "Re-grading against the current task is unavailable here." };
  if (context.scope.groupId !== undefined)
    return {
      error: "A repository group's tasks can't be re-graded against their current version.",
    };
  if (input.condition?.environment)
    return { error: "A run in an environment can't be re-graded against the current task." };
  const current = await context.dataset.select();
  const width = input.harnesses.length;
  const tasks = [...input.tasks];
  const widened = new Set<number>();
  for (const position of new Set(indices.map((index) => Math.floor(index / width)))) {
    const frozen = tasks[position];
    if (!frozen) return { error: "Trial index out of range" };
    const group = Array.from({ length: width }, (_, i) => position * width + i);
    const matches = current.filter((task) => task.taskId === frozen.taskId);
    const [latest] = matches;
    const problem = !group.every((index) => {
      const trial = trials[index];
      return trial?.solverArchiveKey && trial.status !== "queued" && trial.status !== "running";
    })
      ? `${frozen.taskId} is graded on every harness together, and one has no finished trial with saved agent files.`
      : !latest
        ? `${frozen.taskId} is no longer in this benchmark.`
        : matches.length > 1
          ? `${frozen.taskId} is ambiguous in this benchmark.`
          : undefined;
    if (problem || !latest) {
      if (explicit) return { error: problem ?? "Task not found" };
      continue;
    }
    for (const index of group) widened.add(index);
    if (latest.runId === frozen.runId) continue;
    tasks[position] = { ...latest, replaces: trials[position * width]?.runId ?? frozen.runId };
  }
  if (widened.size === 0) return { error: "No task can be re-graded against its current version." };
  return { input: { ...input, tasks }, indices: [...widened].sort((a, b) => a - b) };
}

/**
 * `input` with the selected trials' tasks at their limits now, `current` by task key, and whether
 * any differ from what `frozen`, the run as it was reserved, gave them. The rest keep what they ran
 * with. A task `input` swapped for its current version already has that version's limits.
 */
export function withCurrentLimits(
  frozen: EvaluationInput,
  input: EvaluationInput,
  indices: readonly number[],
  current: ReadonlyMap<string, TaskLimitEdits> | undefined,
): { input: EvaluationInput; changed: boolean } {
  const selected = new Set(indices.map((index) => Math.floor(index / input.harnesses.length)));
  let changed = false;
  const tasks = input.tasks.map((task, position) => {
    const ran = frozen.tasks[position];
    if (!ran || !selected.has(position)) return task;
    const limits =
      current?.get(evaluationTaskKey(task.runId, task.taskId)) ??
      (task === ran ? undefined : task.limits);
    if (!limits || isDeepStrictEqual(limits, frozenLimits(frozen, ran))) return task;
    changed = true;
    return { ...task, limits };
  });
  if (!changed) return { input, changed };
  const { agentMinutes = 0, testMinutes = 0 } = taskMinutes(tasks);
  return {
    changed,
    input: {
      ...input,
      tasks,
      agentMinutes: Math.max(input.agentMinutes ?? 0, agentMinutes),
      testMinutes: Math.max(input.testMinutes ?? 0, testMinutes),
    },
  };
}
