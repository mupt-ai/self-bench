import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { reviewAttempt } from "../../code-review/attempt.js";
import { validateValidationBenchRubric } from "../../code-review/grading/validationbench.js";
import type { ReviewCase } from "../../code-review/history/index.js";
import { reviewModel } from "../../code-review/model.js";
import { validationBenchJudgeFamily } from "../../code-review/scoring.js";
import { withReviewSnapshot } from "../../code-review/snapshot/index.js";
import type { reviewStore } from "../../code-review/store.js";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import type { SelfBenchGatewayDeps } from "../../gateway/platform.js";
import { spendCapUsdSchema } from "../../gateway/spend-cap.js";
import { sendJson } from "../http.js";

export const reviewRunSelection = z.strictObject({
  caseId: z.string().regex(/^[a-f0-9]{64}$/),
  reviewer: explanationSelectionSchema,
  novelJudges: z.tuple([explanationSelectionSchema, explanationSelectionSchema]),
  maxCostUsd: spendCapUsdSchema,
  confirmSpend: z.literal(true),
});

export async function executeCodeReview({
  response,
  store,
  seed,
  selection,
  deps,
  orgId,
  token,
}: {
  response: ServerResponse;
  store: ReturnType<typeof reviewStore>;
  seed: ReviewCase;
  selection: z.infer<typeof reviewRunSelection>;
  deps?: SelfBenchGatewayDeps | undefined;
  orgId: number;
  token: string;
}) {
  try {
    validateValidationBenchRubric(seed);
  } catch {
    sendJson(response, 409, {
      error:
        "This case has no valid ValidationBench answer key. Generate and approve a new case before running it.",
    });
    return;
  }
  const [first, second] = selection.novelJudges;
  const a = validationBenchJudgeFamily(first.model);
  const b = validationBenchJudgeFamily(second.model);
  if (!a || !b || a === b) {
    sendJson(response, 400, {
      error: "Choose one Anthropic Claude model and one OpenAI GPT or Codex model as judges.",
    });
    return;
  }
  if (!deps?.checkSpendCap) {
    sendJson(response, 409, {
      error: "This deployment needs a model credential vault and spend controls.",
    });
    return;
  }
  const id = randomUUID();
  // The UI's maximum call count is 13; 45 minutes covers thirteen bounded 180-second
  // requests plus snapshot, judging and persistence overhead.
  const deadline = AbortSignal.timeout(45 * 60_000);
  let stage = "Choose supported hosted text models and saved workspace API keys.";
  try {
    // Resolve all three credentials before sending code or incurring any model spend.
    const [reviewer, firstJudge, secondJudge] = await Promise.all([
      reviewModel(deps, orgId, selection.reviewer, id, "reviewer", deadline),
      reviewModel(deps, orgId, first, id, "novel-judge-1", deadline),
      reviewModel(deps, orgId, second, id, "novel-judge-2", deadline),
    ]);
    stage = "Could not reconstruct the review snapshot. Check GitHub access and snapshot limits.";
    const result = await withReviewSnapshot(seed, { token }, (snapshot) =>
      reviewAttempt(
        {
          id,
          reviewer: selection.reviewer.model,
          novelJudges: [first.model, second.model],
          budgetUsd: selection.maxCostUsd,
        },
        seed,
        snapshot,
        reviewer,
        [firstJudge, secondJudge],
      ),
    );
    stage = "Unable to save review results.";
    await store.saveRun(result);
    if (result.score !== null) {
      sendJson(response, 200, result);
    } else {
      const error =
        result.failure === "grading"
          ? "Grading failed. Check judge availability, spend caps and structured responses."
          : result.failure === "invalid_response"
            ? "The reviewer did not return a valid review. No score was recorded."
            : "Review failed. Check model availability, spend caps and diff size.";
      sendJson(response, 502, { error, id });
    }
  } catch {
    sendJson(response, 400, { error: stage });
  }
}
