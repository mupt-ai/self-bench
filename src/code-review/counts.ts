import type { ReviewRun } from "./store.js";

// Invalid solver JSON is a scored miss. Transport and grading failures aren't.
export function attemptCounts(runs: ReviewRun[]) {
  const scored = runs.filter((r) => r.score !== null).length;
  const gradingFailures = runs.filter((r) => r.score === null && r.failure === "grading").length;
  return {
    attempts: runs.length,
    scored,
    gradingFailures,
    reviewFailures: runs.length - scored - gradingFailures,
    invalidResponses: runs.filter((r) => r.score?.valid === false).length,
  };
}
