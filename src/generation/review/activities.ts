import { ApplicationFailure } from "@temporalio/activity";
import { caseVersionId, reviewStore } from "../../code-review/store.js";
import type { WorkerContext } from "../../temporal/worker-context.js";
import { casesFrom } from "./cases.js";
import { checkDecision } from "./decision.js";
import { datasetJob } from "./job.js";
import type { ReviewSourcePort } from "./port.js";
import type { CaseRef, DatasetDecision, DatasetKey } from "./types.js";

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
    async listCases(key: DatasetKey, pulls: readonly number[]): Promise<CaseRef[]> {
      const cases = casesFrom(await job(key).readPulls(pulls));
      return cases.map((seed) => ({ id: caseVersionId(seed), pull: seed.pullNumber }));
    },
    async publishCases(key: DatasetKey, pulls: readonly number[], decision: DatasetDecision) {
      await port.authorizePublish(key);
      const cases = casesFrom(await job(key).readPulls(pulls));
      const problem = checkDecision(
        cases.map((seed) => ({ id: caseVersionId(seed) })),
        decision,
      );
      if (problem) throw ApplicationFailure.nonRetryable(problem, "InvalidDecision");
      const accepted = new Set(decision.accept);
      const store = reviewStore(artifacts, key.orgId, key.repoId);
      let published = 0;
      let refused = 0;
      for (const seed of cases) {
        if (!accepted.has(caseVersionId(seed))) continue;
        // With its diff saved, opening the published task downloads nothing.
        const diff = await job(key).readDiff(seed.pullNumber);
        if (diff) await store.saveDiff(seed, diff);
        const stored = await store.saveCase(seed);
        if (await store.decide(stored.id, "approve", key.userId)) published++;
        else refused++;
      }
      return { published, declined: decision.reject.length, refused };
    },
    clearDataset: (key: DatasetKey) => job(key).destroy(),
  };
}
