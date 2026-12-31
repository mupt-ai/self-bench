import { ApplicationFailure } from "@temporalio/activity";
import type { ReviewBatchProgress } from "../../code-review/batch.js";
import { reviewStore } from "../../code-review/store.js";
import type { WorkerContext } from "../../temporal/worker-context.js";
import { reviewBatches } from "./batches.js";
import { casesFrom } from "./cases.js";
import { datasetJob } from "./job.js";
import type { ReviewSourcePort } from "./port.js";
import type { DatasetKey } from "./types.js";

export function reviewDatasetActivities({
  vault,
  artifacts,
  port,
}: {
  vault: NonNullable<WorkerContext["vault"]>;
  artifacts: WorkerContext["artifacts"];
  port: ReviewSourcePort;
}) {
  const job = (key: DatasetKey) => datasetJob(vault, key);
  return {
    discoverFixes: (key: DatasetKey) => port.discover(key),
    traceFix: (key: DatasetKey, fix: number) => port.trace(key, fix),
    generateValidationCase: (key: DatasetKey, pull: number, fixes: number[]) =>
      port.generate(key, pull, fixes),
    /** Saves a verified pull request as a dataset task awaiting review. Answers the task's ID. */
    async publishCase(key: DatasetKey, pull: number): Promise<string> {
      await port.authorizePublish(key);
      const [seed] = casesFrom(await job(key).readPulls([pull]));
      if (!seed) throw ApplicationFailure.nonRetryable("No verified case", "MissingCase");
      const store = reviewStore(artifacts, key.orgId, key.repoId);
      // With its diff saved, opening the published task downloads nothing.
      const diff = await job(key).readDiff(pull);
      if (diff) await store.saveDiff(seed, diff);
      return (await store.saveCase(seed)).id;
    },
    reportBatch: (key: DatasetKey, progress: ReviewBatchProgress) =>
      reviewBatches(vault.records, key.orgId, key.repoId).report(key.id, progress),
    clearDataset: (key: DatasetKey) => job(key).destroy(),
  };
}
