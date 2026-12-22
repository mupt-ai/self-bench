import { proxyActivities } from "@temporalio/workflow";
import type { regressionActivities } from "../../generation/regressions/activities.js";
import type { Key } from "../../generation/regressions/job.js";
import { harbor, record, task } from "../shared/activity-options.js";
import { nonCancellable, rethrowCancellation } from "../shared/cancellation.js";

type Activities = ReturnType<typeof regressionActivities>;

const state = proxyActivities<Activities>(record());
const history = proxyActivities<Activities>(task({ timeout: "5 minutes", attempts: 2 }));

/**
 * Replays blamed PR regressions against review history and publishes verified cases.
 * Only identifiers and bounded, non-sensitive outcomes enter Temporal history.
 */
export async function selfBenchReviewRegressionWorkflow(key: Key) {
  const sandbox = proxyActivities<Activities>(
    harbor({ timeout: "24 minutes", attempts: 1, heartbeat: "1 minute" }),
  );
  const rejected: { pullNumber: number; reason: string }[] = [];
  const failed: number[] = [];
  try {
    const numbers = await history.discoverReviewFixes(key);
    for (const pullNumber of numbers) {
      try {
        const reason =
          (await history.traceReviewFix(key, pullNumber)) ??
          (await sandbox.verifyReviewFix(key, pullNumber));
        if (reason) rejected.push({ pullNumber, reason });
      } catch (e) {
        rethrowCancellation(e);
        failed.push(pullNumber);
      }
    }
    const ids = await state.publishReviewFixes(key);
    return { cases: ids.map((id) => ({ id })), rejected, failed };
  } finally {
    await nonCancellable(() => state.clearReviewFixes(key));
  }
}
