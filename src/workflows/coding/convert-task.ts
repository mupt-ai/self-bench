import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import { executeChild, ParentClosePolicy, proxyActivities } from "@temporalio/workflow";
import type { ConversionOutcome } from "../../generation/tasks/task-conversion.js";
import type { VerifyingCredential } from "../../generation/tasks/task-image-rebuild.js";
import type {
  TaskImageActivities,
  TaskImageRebuildActivities,
} from "../../generation/tasks/task-images-activity.js";
import { harbor, task } from "../shared/activity-options.js";
import { type BackfillResult, runBackfill } from "../shared/concurrency.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";
import type { TaskBackfill } from "./build-task-images.js";

/** The workflow ID that serializes one task row's conversion. */
function taskConversionWorkflowId(taskRowId: number): string {
  return `task-conversion/${taskRowId}`;
}

interface TaskConversionBackfill extends TaskBackfill {
  /** Checks tasks from managed runs on this credential, when the deployment offers none. */
  readonly managed?: VerifyingCredential;
}

const images = proxyActivities<TaskImageActivities>(task({ timeout: "5 minutes", attempts: 5 }));
// A conversion runs both image builds, then Harbor's smoke, nop and oracle runs.
const rebuilding = () =>
  proxyActivities<TaskImageRebuildActivities>(
    harbor({ timeout: "7 hours", attempts: 3, heartbeat: "10 minutes" }),
  );

/**
 * One task's conversion, alone on its own workflow ID so a retry or a second backfill never runs
 * a second conversion of the same row: the two would build under the same image names, and the
 * loser's cleanup would be the winner's images to delete.
 *
 * @public
 */
export async function selfBenchTaskConversionWorkflow(
  taskRowId: number,
  managed?: VerifyingCredential,
): Promise<ConversionOutcome> {
  return await whenSandboxFree(() => rebuilding().convertTask(taskRowId, managed));
}

/**
 * An operator's one-off: converts every kept task still authored as definition.json to native
 * files (task-conversion.ts), a few at a time. A row takes its converted bundle and images only if
 * every gate passes; one the conversion cannot write is reported `unconvertible` with why, for an
 * author to revise. Operators start it by name via Temporal CLI.
 *
 * @public
 */
export async function selfBenchTaskConversionBackfillWorkflow(
  input: TaskConversionBackfill,
): Promise<BackfillResult> {
  const rows = input.rowIds ? [...input.rowIds] : await images.legacyTasks(input.repoIds);
  return await runBackfill(rows, input, async (row) => {
    try {
      const outcome = await executeChild(selfBenchTaskConversionWorkflow, {
        workflowId: taskConversionWorkflowId(row),
        args: [row, input.managed],
        parentClosePolicy: ParentClosePolicy.ABANDON,
      });
      if ("gate" in outcome) return `${outcome.status} at ${outcome.gate}`;
      return "reason" in outcome ? `${outcome.status}: ${outcome.reason}` : outcome.status;
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return "already running";
      throw error;
    }
  });
}
