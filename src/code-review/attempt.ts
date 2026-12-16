import type { ReviewCase } from "./history/index.js";
import { type Completion, type ReviewContext, runReview } from "./runner.js";
import type { ReviewSnapshot } from "./snapshot/index.js";
import type { ReviewRun } from "./store.js";

// Preserve failed attempts for denominators, without retaining provider errors or prompts.
export async function reviewAttempt(
  metadata: Pick<ReviewRun, "id" | "reviewer" | "grader">,
  seed: ReviewCase,
  snapshot: ReviewSnapshot,
  context: ReviewContext,
  reviewer: Completion,
  grader: Completion,
): Promise<ReviewRun> {
  const start = Date.now();
  const common = {
    ...metadata,
    caseId: seed.id,
    context,
    createdAt: new Date(start).toISOString(),
  };
  let grading = false;
  let latencyMs = 0;
  let gradingCostUsd: number | null = 0;
  let reviewCostUsd: number | null = 0;
  try {
    const score = await runReview({
      seed,
      snapshot,
      context,
      reviewer: async (prompt) => {
        const answer = await reviewer(prompt);
        reviewCostUsd =
          reviewCostUsd === null || answer.costUsd === null ? null : reviewCostUsd + answer.costUsd;
        return answer;
      },
      judge: async (prompt) => {
        latencyMs = Date.now() - start;
        grading = true;
        gradingCostUsd = null;
        const answer = await grader(prompt);
        gradingCostUsd = answer.costUsd;
        return answer.text;
      },
    });
    return { ...common, score, gradingCostUsd, durationMs: Date.now() - start };
  } catch {
    return {
      ...common,
      score: null,
      latencyMs: grading ? latencyMs : Date.now() - start,
      failure: grading ? "grading" : "review",
      reviewCostUsd: grading ? reviewCostUsd : null,
      gradingCostUsd,
      durationMs: Date.now() - start,
    };
  }
}
