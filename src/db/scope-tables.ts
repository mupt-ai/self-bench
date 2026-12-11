import { type EvaluationScope, scopeOf } from "../contracts/evaluation-scope.js";
import { benchmarks, evaluations, repos, repositoryGroups, runBatches } from "./schema.js";

/**
 * Where each kind of evaluation scope lives in the database: the table that owns it (and its org),
 * and the columns on `evaluations` and `run_batches` naming it.
 */
export function scopeTables(scope: EvaluationScope) {
  const { repoId, benchmarkId, groupId } = scopeOf(scope);
  if (repoId !== undefined)
    return {
      id: repoId,
      owner: repos,
      evaluation: evaluations.repoId,
      batch: runBatches.repoId,
    };
  if (benchmarkId !== undefined)
    return {
      id: benchmarkId,
      owner: benchmarks,
      evaluation: evaluations.benchmarkId,
      batch: runBatches.benchmarkId,
    };
  return {
    id: groupId ?? 0,
    owner: repositoryGroups,
    evaluation: evaluations.groupId,
    batch: runBatches.groupId,
  };
}
