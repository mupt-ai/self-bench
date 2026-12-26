import type { ReviewRun } from "./store.js";

/** Historical counters for read-only legacy results. */
export function attemptCounts(runs: ReviewRun[]) {
  const legacy = runs.filter((r) => r.protocol === undefined);
  const scored = legacy.filter((r) => r.score !== null).length;
  const gradingFailures = legacy.filter((r) => r.score === null && r.failure === "grading").length;
  return {
    attempts: legacy.length,
    scored,
    gradingFailures,
    reviewFailures: legacy.length - scored - gradingFailures,
    invalidResponses: legacy.filter((r) => r.score?.valid === false).length,
  };
}
