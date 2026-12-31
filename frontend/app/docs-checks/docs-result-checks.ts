import { harnessLabel } from "../../../src/contracts/harnesses";
import { docsSide } from "../../../src/evaluation/docs-comparison";
import type { EvaluationRun } from "../../shared/api/evaluation";

export type DocsResultCheck = {
  id: string;
  name: string;
  baseline: boolean;
  model: string;
  harness: string;
  createdAt: string;
  before?: EvaluationRun;
  after?: EvaluationRun;
};

// The API lists newest runs first. Snapshot names carry the direction; only batchId identifies
// a single check across reruns.
export function docsResultChecks(runs: readonly EvaluationRun[]) {
  const groups = new Map<string, EvaluationRun[]>();
  for (const run of runs) {
    if (!run.batchId) continue;
    const batch = groups.get(run.batchId) ?? [];
    batch.push(run);
    groups.set(run.batchId, batch);
  }
  const checks: DocsResultCheck[] = [];
  for (const [id, group] of groups) {
    const [first] = group;
    const harness = first.harnesses[0];
    if (
      group.length > 2 ||
      !harness ||
      group.some(
        (run) =>
          run.model !== first.model ||
          run.modelName !== first.modelName ||
          run.thinking !== first.thinking ||
          run.harnesses.length !== 1 ||
          run.harnesses[0] !== harness ||
          run.trials.some((trial) => trial.harness !== harness),
      )
    )
      continue;
    const snapshot = (run: EvaluationRun) =>
      docsSide(run.condition?.environment?.name ?? run.condition?.name);
    const name = snapshot(first)?.group;
    if (!name || group.some((run) => snapshot(run)?.group !== name)) continue;
    const before = group.find((run) => snapshot(run)?.side === "before");
    const after = group.find((run) => snapshot(run)?.side === "after");
    const baseline = name === "baseline";
    if ((baseline && !after) || group.some((run) => run !== before && run !== after)) continue;
    const pr = /(?:PR |#)(\d+)$/.exec(name)?.[1];
    checks.push({
      id,
      before,
      after,
      baseline,
      name: pr ? `PR #${pr}` : baseline ? "With vs. Without Docs" : "Docs Update",
      model: first.modelLabel,
      harness: harnessLabel(harness),
      createdAt: first.createdAt,
    });
  }
  return checks;
}
