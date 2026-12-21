import type { EvaluationInput } from "../types.js";

/** The longest of the tasks' own limits, for registry tasks, which run with them. */
export function taskMinutes(tasks: EvaluationInput["tasks"]): { taskMinutes?: number } {
  const minutes = tasks.flatMap((task) => (task.minutes ? [task.minutes] : []));
  return minutes.length ? { taskMinutes: Math.max(...minutes) } : {};
}
