import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import {
  defineSignal,
  executeChild,
  ParentClosePolicy,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";
import type { RebuildOutcome } from "../../generation/tasks/task-image-rebuild.js";
import type { TaskImageOutcome } from "../../generation/tasks/task-images.js";
import type {
  TaskImageActivities,
  TaskImageRebuildActivities,
} from "../../generation/tasks/task-images-activity.js";
import { harbor, task } from "../shared/activity-options.js";
import { type BackfillOptions, type BackfillResult, runBackfill } from "../shared/concurrency.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";

/** Sent by the API after a task's review changes or the task is deleted. */
export const taskReviewChanged = defineSignal("taskReviewChanged");

/** The workflow ID that serializes one task row's image changes. */
export function taskImagesWorkflowId(taskRowId: number): string {
  return `task-images/${taskRowId}`;
}

/** Which tasks a backfill covers, and how many it works on at once. */
export interface TaskBackfill extends BackfillOptions {
  /** Every task it applies to in these repositories, or in all when left out. */
  readonly repoIds?: readonly number[];
  /** Exactly these task rows instead, for a pilot. */
  readonly rowIds?: readonly number[];
}

const images = proxyActivities<TaskImageActivities>(task({ timeout: "5 minutes", attempts: 5 }));
// A rebuild is a check: both image builds, then Harbor's smoke, nop and oracle runs.
const rebuilding = () =>
  proxyActivities<TaskImageRebuildActivities>(
    harbor({ timeout: "7 hours", attempts: 3, heartbeat: "10 minutes" }),
  );

/**
 * Keeps one task's images in step with its review. A person rejecting or deleting the task removes
 * them, unless something pins them; a kept task without them (accepted before images were built,
 * or approved again after a rejection removed them) is rebuilt and checked again. A review that
 * changes meanwhile is reconciled again afterwards, against the row as it is then.
 */
export async function selfBenchTaskImagesWorkflow(
  taskRowId: number,
): Promise<TaskImageOutcome | RebuildOutcome> {
  let changed = true;
  setHandler(taskReviewChanged, () => {
    changed = true;
  });
  let outcome: TaskImageOutcome | RebuildOutcome = { status: "skipped", reason: "Not reconciled" };
  while (changed) {
    changed = false;
    outcome = await images.reconcileTaskImages(taskRowId);
    if (outcome.status === "unbuilt")
      outcome = await whenSandboxFree(() => rebuilding().rebuildTaskImages(taskRowId));
  }
  return outcome;
}

/**
 * An operator's one-off: gives every kept task that runs on its Dockerfiles the images new tasks
 * get, by running each row's selfBenchTaskImagesWorkflow, a few at a time, on the normal workers.
 * Returns each row's outcome; a row whose workflow is already running reports so and is left to it.
 * Operators start it by name via Temporal CLI, so nothing in the code calls it.
 *
 * @public
 */
export async function selfBenchTaskImagesBackfillWorkflow(
  input: TaskBackfill,
): Promise<BackfillResult> {
  const rows = input.rowIds ? [...input.rowIds] : await images.tasksWithoutImages(input.repoIds);
  return await runBackfill(rows, input, async (row) => {
    try {
      const outcome = await executeChild(selfBenchTaskImagesWorkflow, {
        workflowId: taskImagesWorkflowId(row),
        args: [row],
        parentClosePolicy: ParentClosePolicy.ABANDON,
      });
      return "gate" in outcome ? `${outcome.status} at ${outcome.gate}` : outcome.status;
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return "already running";
      throw error;
    }
  });
}
