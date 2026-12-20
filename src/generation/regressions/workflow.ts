import { CancellationScope, isCancellation, proxyActivities } from "@temporalio/workflow";
import { harbor, record, task } from "../../temporal/activity-options.js";
import type { regressionActivities } from "./activities.js";
import type { Key } from "./job.js";

type Activities = ReturnType<typeof regressionActivities>;
const state = proxyActivities<Activities>(record());
const history = proxyActivities<Activities>(task({ timeout: "5 minutes", attempts: 2 }));
// Only identifiers and bounded, non-sensitive outcomes go into Temporal history.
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
        if (isCancellation(e)) throw e;
        failed.push(pullNumber);
      }
    }
    const ids = await state.publishReviewFixes(key);
    return { cases: ids.map((id) => ({ id })), rejected, failed };
  } finally {
    await CancellationScope.nonCancellable(() => state.clearReviewFixes(key));
  }
}
