import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VALIDATIONBENCH_PROTOCOL } from "../../../../src/code-review/scoring";
import { ReviewResults } from "./ReviewResults";

test("ungraded runs are not misses or free calls", () => {
  const html = renderToStaticMarkup(
    <ReviewResults
      cases={[]}
      runs={[
        {
          id: "r",
          protocol: VALIDATIONBENCH_PROTOCOL,
          novelJudges: ["a", "b"],
          caseId: "c",
          createdAt: "2026-01-01",
          reviewer: "a",
          grader: "b",
          context: "agent",
          score: null,
          failure: "grading",
          durationMs: 2000,
          latencyMs: 1200,
          reviewCostUsd: 0.01,
          gradingCostUsd: null,
        },
      ]}
    />,
  );
  expect(html).toContain("0 of 1 scored");
  expect(html).toContain("1 grading failures");
  expect(html).toContain("$0.0100");
  expect(html).toContain("Unknown");
  expect(html).toContain("1.2s");
  expect(html).not.toContain("0.0%");
});
