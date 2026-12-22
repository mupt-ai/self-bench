import { isCancellation, proxyActivities } from "@temporalio/workflow";
import type { CandidateWorkflowInput, DiscoveryResult } from "../../contracts/index.js";
import type { BatchActivities } from "../../generation/batches/activities.js";
import { CANCELLED, type Outcome } from "../../generation/batches/record.js";
import type {
  DiscoveryShardInput,
  WorkerActivities,
} from "../../generation/pipeline/activities.js";
import { task } from "../shared/activity-options.js";
import { rootMessage } from "../shared/cancellation.js";
import { runAllSettled } from "../shared/concurrency.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";

const discovery = proxyActivities<Pick<WorkerActivities, "startDiscoveryShard">>(
  task({ timeout: "1 hour", attempts: 3, heartbeat: "5 minutes" }),
);
const finish = proxyActivities<Pick<WorkerActivities, "finishDiscoveryShard">>(
  task({ timeout: "15 minutes", attempts: 5 }),
);

export type SourcingActivities = Pick<
  BatchActivities,
  "prepareBatch" | "recordBatchShard" | "planBatch"
>;

export type PlannedCandidate = {
  workflowId: string;
  input: CandidateWorkflowInput;
};

/**
 * Settles one child workflow's result or failure. A failure or isolated child cancellation settles
 * only that item; once the parent batch itself is cancelled, the error propagates.
 */
export async function settleChildOutcome<T>(
  run: Promise<T>,
  isCancelled: () => boolean,
): Promise<Outcome<T>> {
  try {
    return { result: await run };
  } catch (error) {
    if (isCancelled()) throw error;
    return { error: isCancellation(error) ? CANCELLED : rootMessage(error) };
  }
}

/**
 * Sources PR candidates for a coding dataset batch:
 * 1. Fetches merged PRs and partitions them into discovery shards (`prepareBatch`).
 * 2. Runs every discovery shard in parallel (`selfBenchDiscoveryShardWorkflow`) and records each
 *    shard's outcome (`recordBatchShard`).
 * 3. Consolidates shard discoveries and plans the target candidates (`planBatch`).
 *
 * Runs inline inside `selfBenchBatchWorkflow` so the Temporal command sequence stays identical.
 */
export async function sourcePrCandidates(
  runId: string,
  activities: SourcingActivities,
  runShard: (workflowId: string, input: DiscoveryShardInput) => Promise<DiscoveryResult>,
  isCancelled: () => boolean,
): Promise<PlannedCandidate[]> {
  const shards = await activities.prepareBatch(runId);
  if (!shards.length) return [];

  await runAllSettled(shards, async ({ workflowId, input }, index) => {
    const outcome = await settleChildOutcome(runShard(workflowId, input), isCancelled);
    await activities.recordBatchShard(runId, index, outcome);
  });

  return await activities.planBatch(runId);
}

/** One discovery shard of a batch; `prepareBatch` fetched and staged its merged PR window. */
export async function selfBenchDiscoveryShardWorkflow(
  input: DiscoveryShardInput,
): Promise<DiscoveryResult> {
  const outcome = await whenSandboxFree(() => discovery.startDiscoveryShard(input));
  return await finish.finishDiscoveryShard({ ...input, outcome });
}
