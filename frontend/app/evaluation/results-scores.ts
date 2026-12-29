import { trialScore } from "../../../src/contracts/scoring";
import type { EvaluationTrial } from "../../shared/api/evaluation";

export function gradedScore(trial: EvaluationTrial): number | undefined {
  if (trial.status !== "completed" || trial.modelVerified === false) return undefined;
  return trialScore(trial);
}

/** No declared scale on legacy scalar trials: infer it from a rubric or a fractional grade. */
export function hasScalarScore(trial: EvaluationTrial): boolean {
  const score = gradedScore(trial);
  return trial.rubric !== undefined || (score !== undefined && score !== 0 && score !== 1);
}

export function summarizeScores(trials: readonly EvaluationTrial[]) {
  const scores = trials.flatMap((trial) => gradedScore(trial) ?? []);
  return {
    graded: scores.length,
    mean: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : undefined,
  };
}

export const formatScore = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 }).format;

export function scoreTick(percent: number): string {
  return percent >= 0 && percent <= 100 ? formatScore(percent / 100) : "";
}
