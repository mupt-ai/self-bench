import { isCancellation, proxyActivities } from "@temporalio/workflow";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import type { DatasetKey, PullOutcome } from "../../generation/review/types.js";
import { harbor, task } from "../../temporal/activity-options.js";

type Activities = ReturnType<typeof reviewDatasetActivities>;

/**
 * One PR's check, as a child of a dataset run. It reconstructs the case evidence from the PR's
 * history. When the run verifies, the case also needs its regression's cause traced and replayed
 * in the isolated sandbox, and only a verified case is a candidate. A gate's verdict is `rejected`;
 * an infrastructure error is `failed`. Only cancellation propagates.
 */
export async function selfBenchCodeReviewCaseWorkflow(
  key: DatasetKey,
  pull: number,
  verify: boolean,
): Promise<PullOutcome> {
  const github = proxyActivities<Activities["workflows"]>(
    task({ timeout: "5 minutes", attempts: 2 }),
  );
  const sandbox = proxyActivities<Activities["harbor"]>(
    harbor({ timeout: "24 minutes", attempts: 1, heartbeat: "1 minute" }),
  );
  try {
    const reconstructed = await github.reconstructPull(key, pull);
    if (reconstructed.status === "rejected")
      return { pull, status: "rejected", reason: reconstructed.reason };
    if (!verify) return { pull, status: "candidate" };
    const traced = await github.tracePull(key, pull);
    if (traced.status === "rejected") return { pull, status: "rejected", reason: traced.reason };
    const verdict = await sandbox.verifyPull(key, pull);
    return verdict.status === "verified"
      ? { pull, status: "candidate" }
      : { pull, status: "rejected", reason: verdict.reason };
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { pull, status: "failed" };
  }
}
