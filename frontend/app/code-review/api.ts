import { requestJson } from "../../shared/api/client";

type ReviewCounts = Record<string, { cases: number; needsReview: number; approved: number }>;

/** Code Review cases by decision, per repository; excluded ones aren't counted. */
export async function fetchReviewCounts(org: string): Promise<ReviewCounts> {
  const url = `/api/orgs/${encodeURIComponent(org)}/code-review-counts`;
  return (await requestJson<{ counts: ReviewCounts }>(url)).counts;
}
