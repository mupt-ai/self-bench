import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FailedReviewNotice } from "./ResultsPage";
import type { RunJob } from "./useReviewRunJobs";

const failed: RunJob = {
  id: "run",
  caseId: "case",
  reviewer: "model",
  status: "failed",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  error: "The worker stopped.",
};

test("failed jobs disclose known and unknown costs without treating missing costs as zero", () => {
  const render = (job: RunJob) => renderToStaticMarkup(<FailedReviewNotice job={job} />);
  expect(render({ ...failed, totalCostUsd: 1.25 })).toContain("$1.2500");
  const unknown = render({ ...failed, totalCostUsd: null, knownCostUsd: 0.5 });
  expect(unknown).toContain("Total run cost: Unknown");
  expect(unknown).toContain("$0.5000");
  expect(unknown).toContain("additional charges may apply");
  const archived = render(failed);
  expect(archived).toContain("Total run cost: Unknown");
  expect(archived).not.toContain("$0.0000");
});
