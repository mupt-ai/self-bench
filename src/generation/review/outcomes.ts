import type { PullOutcome } from "./types.js";

export interface DatasetSummary {
  scanned: number;
  /** The budget/access guard or an uncertain paid call stopped further inference. */
  stopped?: boolean;
  /** PRs whose evidence passed the gates. */
  candidates: number;
  /** A gate said the PR does not qualify. Deterministic; re-running gives the same answer. */
  rejected: { pull: number; reason: string }[];
  /** An infrastructure error ended the PR's check. Not evidence against it; re-run to retry. */
  failed: number[];
}

/** Keeps "the PR does not qualify" apart from "we could not check the PR". */
export function summarizeOutcomes(outcomes: readonly PullOutcome[]): DatasetSummary {
  return {
    scanned: outcomes.length,
    candidates: outcomes.filter((o) => o.status === "candidate").length,
    rejected: outcomes.flatMap((o) =>
      o.status === "rejected" ? [{ pull: o.pull, reason: o.reason }] : [],
    ),
    failed: outcomes.flatMap((o) => (o.status === "failed" ? [o.pull] : [])),
  };
}
