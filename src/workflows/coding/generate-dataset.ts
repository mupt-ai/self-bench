import {
  ChildWorkflowCancellationType,
  executeChild,
  isCancellation,
  ParentClosePolicy,
  proxyActivities,
} from "@temporalio/workflow";
import type {
  CandidateWorkflowInput,
  CandidateWorkflowResult,
  DiscoveryResult,
} from "../../contracts/index.js";
import type { BatchActivities } from "../../generation/batches/activities.js";
import type { DiscoveryShardInput } from "../../generation/pipeline/activities.js";
import { record, task } from "../shared/activity-options.js";
import { isWorkflowCancelled, nonCancellable, rootMessage } from "../shared/cancellation.js";
import { runAllSettled } from "../shared/concurrency.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";
import { selfBenchAuthorWorkflow } from "./author-task.js";
import {
  selfBenchDiscoveryShardWorkflow,
  settleChildOutcome,
  sourcePrCandidates,
} from "./source-pr-candidates.js";

const records = proxyActivities<BatchActivities>(record());
// Fetching merged PRs, thousands for a focused batch; the same fetch finding none again cannot
// succeed.
const preparing = proxyActivities<Pick<BatchActivities, "prepareBatch">>(
  task({ timeout: "15 minutes", attempts: 3, final: ["NoEligiblePullRequestsError"] }),
);
// Packaging accepted bundles in a sandbox.
const exporting = proxyActivities<Pick<BatchActivities, "exportBatch">>(
  task({ timeout: "1 hour", attempts: 3 }),
);
// Candidates keep their own deadline (selfBenchAuthorWorkflow), so they settle their rows.
const child = {
  cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
  parentClosePolicy: ParentClosePolicy.TERMINATE,
};

export interface BatchChildren {
  shard(workflowId: string, input: DiscoveryShardInput): Promise<DiscoveryResult>;
  candidate(workflowId: string, input: CandidateWorkflowInput): Promise<CandidateWorkflowResult>;
}

/**
 * One generation batch, `<runId>`: sources PR candidates (`sourcePrCandidates`), authors every
 * planned candidate as a child workflow (`<runId>/candidate/<candidateId>`), and exports the
 * accepted tasks. Each step writes the batch record. Cancelling the batch cancels every child and
 * waits for it to stop; closing it any other way terminates them.
 */
export async function selfBenchBatchWorkflow(runId: string): Promise<void> {
  // A result that lands while a cancel is pending is still recorded.
  const keep =
    <A extends unknown[]>(write: (...args: A) => Promise<void>) =>
    (...args: A) =>
      nonCancellable(() => write(...args));
  try {
    await runBatch(
      runId,
      {
        prepareBatch: preparing.prepareBatch,
        recordBatchShard: keep(records.recordBatchShard),
        planBatch: records.planBatch,
        recordBatchCandidate: keep(records.recordBatchCandidate),
        exportBatch: (id) => whenSandboxFree(() => exporting.exportBatch(id)),
      },
      {
        shard: (workflowId, input) =>
          executeChild(selfBenchDiscoveryShardWorkflow, { ...child, workflowId, args: [input] }),
        candidate: (workflowId, input) =>
          executeChild(selfBenchAuthorWorkflow, { ...child, workflowId, args: [input] }),
      },
      isWorkflowCancelled,
    );
  } catch (error) {
    if (isWorkflowCancelled() || isCancellation(error)) {
      await nonCancellable(() => records.recordBatchCancelled(runId));
      if (isCancellation(error)) throw error;
      return;
    }
    await nonCancellable(() => records.failBatch(runId, rootMessage(error)));
  }
}

/**
 * The batch's steps. A child that fails, or is cancelled on its own, settles only its own item;
 * once the batch itself is cancelled, every child's end propagates after all of them stop.
 */
export async function runBatch(
  runId: string,
  activities: Pick<
    BatchActivities,
    "prepareBatch" | "recordBatchShard" | "planBatch" | "recordBatchCandidate" | "exportBatch"
  >,
  children: BatchChildren,
  cancelled: () => boolean,
): Promise<void> {
  const candidates = await sourcePrCandidates(runId, activities, children.shard, cancelled);
  if (!candidates.length) return;

  await runAllSettled(candidates, async ({ workflowId, input }, index) => {
    const outcome = await settleChildOutcome(children.candidate(workflowId, input), cancelled);
    await activities.recordBatchCandidate(runId, index, outcome);
  });

  await activities.exportBatch(runId);
}
