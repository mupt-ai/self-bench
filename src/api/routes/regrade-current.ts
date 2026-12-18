import type { EvaluationInput, EvaluationTrial } from "../../evaluation/types.js";
import type { Context } from "./regrade.js";

/**
 * `input` with the tasks of the selected trials swapped for their current versions in the scope,
 * so a re-grade reads the ground truth, judge prompt and verifier as they are now. A task that is
 * unchanged keeps its frozen entry. The trials move to the new version when they finish
 * (gradeTrial), so its results count where the old version's no longer do.
 *
 * A task's entry is shared by every harness's trial of it, so all of them are graded together:
 * `indices` comes back widened to each selected task's trials. A task with a trial that can't be
 * graded is refused when `explicit` (the caller named trials), and otherwise left out.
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
    const matches = current.filter((task) => task.taskId === frozen.taskId);
    const [latest] = matches;
    if (!latest) return { error: `${frozen.taskId} is no longer in this benchmark.` };
    if (matches.length > 1) return { error: `${frozen.taskId} is ambiguous in this benchmark.` };
    const group = Array.from({ length: width }, (_, i) => position * width + i);
    const ready = group.every((index) => {
      const trial = trials[index];
      return trial?.solverArchiveKey && trial.status !== "queued" && trial.status !== "running";
    });
    if (!ready) {
      if (!explicit) continue;
      return {
        error: `${frozen.taskId} is graded on every harness together, and one has no finished trial with saved agent files.`,
      };
    }
    for (const index of group) widened.add(index);
    if (latest.runId === frozen.runId) continue;
    tasks[position] = { ...latest, replaces: trials[position * width]?.runId ?? frozen.runId };
  }
  if (widened.size === 0) return { error: "No task has finished trials on every harness." };
  return { input: { ...input, tasks }, indices: [...widened].sort((a, b) => a - b) };
}
