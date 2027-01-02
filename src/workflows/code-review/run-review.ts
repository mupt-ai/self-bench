import { proxyActivities } from "@temporalio/workflow";
import type { reviewRunActivities } from "../../code-review/run/activities.js";
import type { RunKey } from "../../code-review/run/contracts.js";
import { record, task } from "../shared/activity-options.js";

type Activities = ReturnType<typeof reviewRunActivities>;

/** Only IDs enter Temporal. Once an activity might have called a provider it is never replayed. */
export async function selfBenchValidationBenchReviewWorkflow(key: RunKey): Promise<void> {
  const paid = proxyActivities<Activities>({
    ...task({ timeout: "47 minutes", attempts: 1, heartbeat: "45 seconds" }),
    scheduleToStartTimeout: "10 minutes",
  });
  const records = proxyActivities<Activities>(record());
  let current: RunKey | undefined = key;
  while (current) {
    try {
      await paid.executeValidationBenchReview(current);
    } catch {
      // Heartbeat timeouts, lost workers and preemption all take the same fail-closed path.
    }
    current = await records.settleValidationBenchReview(current);
  }
}
