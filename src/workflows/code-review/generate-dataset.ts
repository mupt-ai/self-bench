import { CancellationScope, isCancellation, proxyActivities } from "@temporalio/workflow";
import type { ReviewBatchProgress } from "../../code-review/batch.js";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import type { DatasetKey } from "../../generation/review/types.js";
import { record, task } from "../shared/activity-options.js";
import { findCases } from "./find-cases.js";

type Activities = ReturnType<typeof reviewDatasetActivities>;

/**
 * A Code Review batch: find later fixes, trace them to the PRs they correct, verify each, and save
 * what verifies as a task awaiting review. Cancelling the workflow ends the batch and keeps the
 * tasks it already saved.
 */
export async function selfBenchReviewBatchWorkflow(key: DatasetKey): Promise<void> {
  const github = proxyActivities<Activities>(task({ timeout: "5 minutes", attempts: 2 }));
  const models = proxyActivities<Activities>(task({ timeout: "35 minutes", attempts: 1 }));
  const records = proxyActivities<Activities>(record({ attempts: 3 }));
  const state: ReviewBatchProgress = {
    phase: "discovery",
    fixes: 0,
    read: 0,
    skipped: [],
    originals: [],
  };
  const report = () => records.reportBatch(key, state);
  try {
    await report();
    const { discoverFixes } = github;
    const { traceFix, generateValidationCase } = models;
    const { publishCase } = records;
    await findCases(
      key,
      { discoverFixes, traceFix, generateValidationCase, publishCase },
      state,
      report,
    );
    state.phase = "complete";
  } catch (error) {
    state.phase = isCancellation(error) ? "cancelled" : "failed";
    throw error;
  } finally {
    // Clearing the private records also stops a model step still running on the API, so it happens
    // even when the last report cannot be saved.
    await CancellationScope.nonCancellable(async () => {
      try {
        await report();
      } finally {
        await records.clearDataset(key);
      }
    });
  }
}
