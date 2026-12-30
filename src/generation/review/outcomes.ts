import type { PullOutcome } from "./types.js";

export interface DatasetSummary {
  /** Later PRs read for a bug they correct. */
  scanned: number;
  /** The budget/access guard or an uncertain model call stopped the run early. */
  stopped?: boolean;
  /** PRs whose evidence passed the gates. */
  candidates: number;
  /** The PR does not qualify, and why. */
  rejected: { pull: number; reason: string }[];
  /** An infrastructure error ended the PR's check. Not evidence against it; re-run to retry. */
  failed: number[];
}

/** Keeps "the PR does not qualify" apart from "we could not check the PR". */
export function summarizeOutcomes(
  outcomes: readonly PullOutcome[],
  scanned: number,
  stopped: boolean,
): DatasetSummary {
  return {
    scanned,
    ...(stopped && { stopped }),
    candidates: outcomes.filter((o) => o.status === "candidate").length,
    rejected: outcomes.flatMap((o) =>
      o.status === "rejected" ? [{ pull: o.pull, reason: o.reason }] : [],
    ),
    failed: outcomes.flatMap((o) => (o.status === "failed" ? [o.pull] : [])),
  };
}
