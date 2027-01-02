import { type Client, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import type { ReviewRunJob, ReviewRunJobs } from "../../db/review-run-jobs.js";
import { selfBenchValidationBenchReviewWorkflow } from "../../workflows/code-review/run-review.js";
import type { RunKey } from "./contracts.js";

/** Retry a lost start with exactly the same durable job. Temporal never reuses its workflow ID. */
export function reviewRunClient(client: Client, taskQueue: string, jobs: ReviewRunJobs) {
  return {
    jobs,
    async dispatch(job: ReviewRunJob) {
      // The root workflow advances its own queue, including after a browser disconnect.
      if (job.status !== "queued" || (job.selection.batch && job.selection.batch.root !== job.id))
        return;
      const key: RunKey = { id: job.id, orgId: job.orgId, repoId: job.repoId, userId: job.userId };
      try {
        await client.withDeadline(Date.now() + 8000, () =>
          client.workflow.start(selfBenchValidationBenchReviewWorkflow, {
            workflowId: `validationbench-review-${key.id}`,
            workflowIdReusePolicy: "REJECT_DUPLICATE",
            workflowExecutionTimeout: 65 * 60_000 * (job.selection.batch?.total ?? 1),
            taskQueue,
            args: [key],
          }),
        );
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
  };
}
