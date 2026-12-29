import type { CredentialInfo } from "../db/credentials.js";
import { composeRuns } from "../harbor/tasks/unsupported.js";
import { BadRequestError } from "../lib/http-error.js";
import { checkResources, resourceRefusal, sandboxMemoryMb } from "../sandbox/resources.js";
import type { EvaluationInput } from "./types.js";

/** Imported Harbor tasks default to 2 GiB. Generated tasks use the executor default. */
export function taskMemoryMb(task: EvaluationInput["tasks"][number] | undefined) {
  return task?.limits?.memoryMb ?? task?.resources?.memoryMb ?? (task?.registry ? 2048 : undefined);
}

/**
 * Checks that the sandbox can run each task, and what each asks for against the sandbox
 * credential's per-sandbox limits, before a batch is saved. A task it can't run or one over a
 * limit refuses the whole batch, naming each such task;
 * warnings (rounding, little headroom) are returned for the requester to see.
 */
export function assertTasksFitSandbox(
  tasks: EvaluationInput["tasks"],
  sandbox: {
    kind: string;
    maxTotalMemoryMb?: number;
    resourceLimits?: CredentialInfo["resourceLimits"];
  },
): string[] {
  const composed = composeRuns(sandbox.kind) ? [] : tasks.filter((task) => task.compose);
  if (composed.length) {
    const names = composed.slice(0, 5).map((task) => task.taskId);
    const more =
      composed.length > names.length ? ` and ${composed.length - names.length} more` : "";
    throw new BadRequestError(
      `Cloud sandboxes can't run Docker Compose, used by ${names.join(", ")}${more}. Leave them out to run the rest.`,
    );
  }
  const checks = tasks.map((task) => ({
    task: task.taskId,
    ...checkResources(task.resources ?? {}, sandbox.resourceLimits, sandbox.kind),
  }));
  // An individual task above the aggregate cap can never make progress in the capacity queue.
  const max = sandbox.maxTotalMemoryMb;
  if (max) {
    for (const task of tasks) {
      const memory = sandboxMemoryMb(sandbox.kind, taskMemoryMb(task));
      if (memory > max)
        throw new BadRequestError(
          `${task.taskId} needs ${memory} MiB, above the credential's total memory limit of ${max} MiB.`,
        );
    }
  }
  const refusal = resourceRefusal(checks);
  if (refusal) throw new BadRequestError(refusal);
  return [
    ...new Set(checks.flatMap((check) => check.warnings.map((line) => `${check.task} ${line}`))),
  ].slice(0, 20);
}
