import type { ArtifactStore } from "../../artifacts/index.js";
import { type EvaluationScope, sameScope } from "../../contracts/evaluation-scope.js";
import type { EvaluationDataset } from "../dataset.js";
import { scopedRuns } from "../scoped-runs.js";
import { live, requireEvaluations } from "../store.js";

/** What purging a scope's hidden results found, or did. */
export interface PurgeReport {
  /** Whether the files were deleted; false for a dry run. */
  applied: boolean;
  /** Runs whose trials were purged, or would be. */
  runs: number;
  /** Hidden trials that held files and had none a release needs. */
  trials: number;
  /** Hidden trials in runs a release names, which stay as they are. */
  keptForReleases: number;
}

interface ReleaseUse {
  usesEvaluations(orgId: number, ids: readonly string[]): Promise<Set<string>>;
}

/**
 * Deletes the files of trials the scope's runs hide (a replaced or deleted task's), except in runs
 * a release names, since a release finds its trials by run and position. A trial's row stays,
 * so no position moves. Without `apply` it only reports.
 */
export async function purgeHiddenResults(
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  orgId: number,
  dataset: Pick<EvaluationDataset, "visible" | "sources">,
  releases: ReleaseUse | undefined,
  apply: boolean,
): Promise<PurgeReport> {
  const report: PurgeReport = { applied: apply, runs: 0, trials: 0, keptForReleases: 0 };
  if (!dataset.visible) return report;
  // Only the scope's own runs: a group's view also lists its members' runs.
  const runs = ((await scopedRuns(artifacts, scope, dataset)).runs ?? []).filter(
    (run) => live(run) && sameScope(run, scope),
  );
  const view = (await dataset.visible(runs)).runs;
  if (view.length !== runs.length) throw new Error("A scope's visible runs must match its runs");
  const hidden = runs.flatMap((run, position) => {
    const shown = new Set(view[position]?.trials);
    const indices = run.trials.flatMap((trial, index) => (shown.has(trial) ? [] : [index]));
    return indices.length ? [{ run, indices }] : [];
  });
  const ids = hidden.map(({ run }) => run.id);
  const used = (await releases?.usesEvaluations(orgId, ids)) ?? new Set<string>();
  const evaluations = requireEvaluations(artifacts);
  for (const { run, indices } of hidden) {
    if (used.has(run.id)) {
      report.keptForReleases += indices.length;
      continue;
    }
    const held = await evaluations.purgeTrials(scope, run.id, indices, apply);
    if (held.length === 0) continue;
    report.runs += 1;
    report.trials += held.length;
  }
  return report;
}
