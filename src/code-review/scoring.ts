import { models } from "../contracts/models.js";
import type { ReviewRun } from "./store.js";

export const VALIDATIONBENCH_PROTOCOL = "validationbench-v1";
export type ReviewSeverity = "P0" | "P1" | "P2";

export interface ValidationBenchCounts {
  seriousFound: number;
  seriousTotal: number;
  creditedComments: number;
  totalComments: number;
}

export function validationBenchMetrics({
  seriousFound,
  seriousTotal,
  creditedComments,
  totalComments,
}: ValidationBenchCounts) {
  const recall = seriousTotal ? seriousFound / seriousTotal : null;
  const precision = totalComments ? creditedComments / totalComments : null;
  const f1 =
    recall === null || precision === null
      ? null
      : recall + precision === 0
        ? 0
        : (2 * recall * precision) / (recall + precision);
  return { recall, precision, f1 };
}

/** Pool opportunities and comments, not percentages. Each completed attempt is independent. */
export function aggregateValidationBench(runs: readonly ReviewRun[]) {
  const counts = { seriousFound: 0, seriousTotal: 0, creditedComments: 0, totalComments: 0 };
  let attempts = 0;
  let scored = 0;
  let reviewFailures = 0;
  let invalidResponses = 0;
  let gradingFailures = 0;
  for (const run of runs) {
    if (run.protocol !== VALIDATIONBENCH_PROTOCOL) continue;
    attempts++;
    if (run.score === null) {
      if (run.failure === "grading") gradingFailures++;
      else if (run.failure === "invalid_response") invalidResponses++;
      else reviewFailures++;
      continue;
    }
    if (run.score.protocol !== VALIDATIONBENCH_PROTOCOL) continue;
    scored++;
    counts.seriousFound += run.score.seriousFound;
    counts.seriousTotal += run.score.seriousTotal;
    counts.creditedComments += run.score.creditedComments;
    counts.totalComments += run.score.totalComments;
  }
  return {
    attempts,
    scored,
    reviewFailures,
    invalidResponses,
    gradingFailures,
    ...counts,
    ...validationBenchMetrics(counts),
  };
}

/** Determine the underlying family, not the gateway or credential that serves it. */
export function validationBenchJudgeFamily(id: string): "anthropic" | "openai" | undefined {
  const alias = models.find((m) => m.id === id || m.nativeModel === id || m.openRouter === id);
  const model = alias?.openRouter ?? id;
  if (/^anthropic\/claude-/.test(model)) return "anthropic";
  if (/^openai\/(?:gpt-|codex-)/.test(model)) return "openai";
}
