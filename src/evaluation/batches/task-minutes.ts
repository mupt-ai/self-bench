import type { TrialMinutes } from "../../contracts/agent-limit.js";
import { runMinutes } from "../../contracts/task-limits.js";
import type { EvaluationInput } from "../types.js";

/**
 * What bounds each trial of a run: for registry tasks, the longest of their own limits; for tasks
 * SelfBench built, the longest agent and test times.
 */
export function taskMinutes(tasks: EvaluationInput["tasks"]): TrialMinutes {
  const minutes = tasks.flatMap((task) => (task.minutes ? [task.minutes] : []));
  return {
    ...(minutes.length ? { taskMinutes: Math.max(...minutes) } : {}),
    ...(tasks.some((task) => task.limits) ? runMinutes(tasks) : {}),
  };
}
