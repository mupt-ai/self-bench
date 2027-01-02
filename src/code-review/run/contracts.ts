import { z } from "zod";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import { spendCapUsdSchema } from "../../gateway/spend-cap.js";

const caseId = z.string().regex(/^[a-f0-9]{64}$/);
export const reviewRunSelection = z.strictObject({
  requestId: z.uuid().transform((id) => id.toLowerCase()),
  caseId,
  additionalCaseIds: z.array(caseId).min(1).max(99).optional(),
  reviewer: explanationSelectionSchema,
  novelJudges: z.tuple([explanationSelectionSchema, explanationSelectionSchema]),
  maxCostUsd: spendCapUsdSchema.optional(),
  confirmSpend: z.literal(true),
});
// Only the server can attach approved revisions and generated job IDs.
export type ReviewRunSelection = z.infer<typeof reviewRunSelection> & {
  batch?: {
    root: string;
    total: number;
    remaining: Array<{ id: string; caseId: string; revision: string; fingerprint: string }>;
  };
};
const runOwner = z.object({
  orgId: z.int().positive(),
  repoId: z.int().positive(),
  userId: z.int().positive(),
});
export const runKey = runOwner.extend({ id: z.uuid() });
export type RunOwner = z.infer<typeof runOwner>;
export type RunKey = z.infer<typeof runKey>;
export const REVIEW_RUN_ACCESS_GRANT = "review-run-access-v1";
export const REVIEW_RUN_QUEUE_MS = 10 * 60_000;
// Thirteen serial requests at up to 180 seconds each, plus snapshot and answer processing.
export const REVIEW_RUN_DEADLINE_MS = 45 * 60_000;
export const REVIEW_RUN_INTERRUPTED =
  "The review was interrupted. It will not resume automatically because a model may already have charged for a request.";
export const REVIEW_RUN_EXPIRED =
  "No worker started this review in time. No model requests were sent.";
