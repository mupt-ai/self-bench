import { record } from "../trials/output.js";

/** Harbor's ATIF trajectory in a trial's files, parsed; undefined when it is missing or not JSON. */
export function readTrajectory(files: Map<string, string>): Record<string, unknown> | undefined {
  const text = [...files].find(([name]) => name.endsWith("/trajectory.json"))?.[1];
  if (!text) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * A trajectory's agent steps, and whether the model `matches` accepts ran every one of them. A
 * step names its own model, else the trajectory's agent does; no agent steps verify nothing.
 */
export function readAgentSteps(
  files: Map<string, string>,
  matches: (value: unknown) => boolean,
):
  | {
      trajectory: Record<string, unknown>;
      steps: Record<string, unknown>[];
      modelVerified: boolean;
    }
  | undefined {
  const trajectory = readTrajectory(files);
  if (!trajectory) return undefined;
  const steps = Array.isArray(trajectory.steps)
    ? trajectory.steps.map(record).filter((step) => step.source === "agent")
    : [];
  const modelVerified =
    steps.length > 0 &&
    steps.every((step) => matches(step.model_name ?? record(trajectory.agent).model_name));
  return { trajectory, steps, modelVerified };
}
