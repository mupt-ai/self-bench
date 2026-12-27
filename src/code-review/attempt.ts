import { parseReview } from "./grading/index.js";
import { gradeValidationBench, validateValidationBenchRubric } from "./grading/validationbench.js";
import type { ReviewCase } from "./history/index.js";
import { type Completion, inspectAndAnswer, runReview } from "./runner.js";
import { VALIDATIONBENCH_PROTOCOL } from "./scoring.js";
import type { ReviewSnapshot } from "./snapshot/index.js";
import { hasPossibleReviewSecret } from "./snapshot/privacy.js";
import type { ValidationBenchRun } from "./store.js";

// Preserve failed attempts and any measured spend, without retaining raw output, errors or prompts.
export async function reviewAttempt(
  metadata: Pick<ValidationBenchRun, "id" | "reviewer" | "novelJudges" | "budgetUsd">,
  seed: ReviewCase,
  snapshot: ReviewSnapshot,
  reviewer: Completion,
  judges: readonly [Completion, Completion],
): Promise<ValidationBenchRun> {
  validateValidationBenchRubric(seed);
  const start = Date.now();
  const common = {
    ...metadata,
    protocol: VALIDATIONBENCH_PROTOCOL,
    grader: metadata.novelJudges[0],
    context: "agent" as const,
    caseId: seed.id,
    createdAt: new Date(start).toISOString(),
  } as const;
  let totalCostUsd: number | null = 0;
  // The budget check and provider request form one serial queue, including tool-follow-up prompts.
  let queue = Promise.resolve();
  let latencyMs = 0;
  let failure: "review" | "invalid_response" | "grading" = "review";
  const reviewCost = { value: 0 as number | null };
  const gradingCost = { value: 0 as number | null };
  const tracked =
    (completion: Completion, cost: { value: number | null }): Completion =>
    async (prompt) => {
      try {
        const answer = await completion(prompt);
        cost.value =
          cost.value === null || answer.costUsd === null ? null : cost.value + answer.costUsd;
        return answer;
      } catch (error) {
        cost.value = null;
        throw error;
      }
    };
  const budgeted =
    (completion: Completion): Completion =>
    (prompt) =>
      queued(async () => {
        if (totalCostUsd === null) throw new Error("Model cost is unknown; stopping the run.");
        if (metadata.budgetUsd !== undefined && totalCostUsd >= metadata.budgetUsd)
          throw new Error("Soft run budget reached; stopping before the next request.");
        let answer: Awaited<ReturnType<Completion>>;
        try {
          answer = await completion(prompt);
        } catch (error) {
          // A failed request may have been billed without returning usage. Fail closed.
          totalCostUsd = null;
          throw error;
        }
        if (answer.costUsd === null || !Number.isFinite(answer.costUsd) || answer.costUsd < 0) {
          totalCostUsd = null;
          throw new Error("Model cost could not be confirmed; stopping the run.");
        }
        totalCostUsd += answer.costUsd;
        return answer;
      });
  function queued<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work, work);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  const completion = (judge: Completion) => (prompt: string) =>
    inspectAndAnswer(snapshot, prompt, budgeted(tracked(judge, gradingCost)), 2);
  try {
    const raw = await runReview(snapshot, budgeted(tracked(reviewer, reviewCost)));
    latencyMs = Date.now() - start;
    failure = "invalid_response";
    if (hasPossibleReviewSecret(raw))
      throw new Error("The reviewer response contains possible credentials.");
    const findings = parseReview(raw);
    if (
      findings.some((finding) =>
        Object.values(finding).some(
          (part) => typeof part === "string" && hasPossibleReviewSecret(part),
        ),
      )
    ) {
      throw new Error("The reviewer response contains possible credentials.");
    }
    failure = "grading";
    const score = await gradeValidationBench({
      seed,
      diff: snapshot.diff,
      findings,
      matchKnown: completion(judges[0]),
      novelJudges: [completion(judges[0]), completion(judges[1])],
      costUsd: reviewCost.value,
      latencyMs,
    });
    return {
      ...common,
      score,
      gradingCostUsd: gradingCost.value,
      totalCostUsd,
      durationMs: Date.now() - start,
    };
  } catch {
    return {
      ...common,
      score: null,
      failure,
      latencyMs: failure === "review" ? Date.now() - start : latencyMs,
      reviewCostUsd: reviewCost.value,
      gradingCostUsd: gradingCost.value,
      totalCostUsd,
      durationMs: Date.now() - start,
    };
  }
}
