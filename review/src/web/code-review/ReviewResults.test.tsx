import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewResults } from "./ReviewResults";

test("ungraded runs are not misses or free calls", () => {
  const html = renderToStaticMarkup(
    <ReviewResults
      cases={[]}
      runs={[
        {
          id: "r",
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
  expect(html).toContain("Recent Attempts Scored: 0/1");
  expect(html).toContain("Grading Failures: 1");
  expect(html).toContain("$0.0100");
  expect(html).toContain("Unknown");
  expect(html).toContain("1.2s");
  expect(html).not.toContain("0.0%");
});
