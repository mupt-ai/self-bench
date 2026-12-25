/** Minutes a solver's agent may work on one task, unless the task says otherwise. */
export const AGENT_MINUTES = 40;

/** Minutes a `harbor run` gets beyond its agent's: sandbox start, agent setup, and the tests. */
const AROUND_AGENT = 80;
/** Test minutes `AROUND_AGENT` has room for. */
const ROOM_FOR_TESTS = 30;

/** What bounds a run's trials: the longest agent and test times of its tasks. */
export interface TrialMinutes {
  agentMinutes?: number;
  testMinutes?: number;
  /** For registry tasks, all of a task's own limits together (its build, agent, and verifier). */
  taskMinutes?: number;
}

/**
 * The limits around one trial, from its run's longest task: the `harbor run`, and the Temporal
 * activity around that (bundle download and artifact upload: 30 minutes more). A registry task's
 * own limits bound its run instead, with 30 minutes for sandbox start and agent setup. The agent
 * and the tests themselves stop at their task.toml's times.
 */
export function trialTimeouts({
  agentMinutes = AGENT_MINUTES,
  testMinutes = 0,
  taskMinutes,
}: TrialMinutes) {
  const minutes =
    taskMinutes !== undefined
      ? taskMinutes + 30
      : agentMinutes + AROUND_AGENT + Math.max(0, testMinutes - ROOM_FOR_TESTS);
  const harborMs = minutes * 60_000;
  return { harborMs, activityMs: harborMs + 30 * 60_000 };
}
