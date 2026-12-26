import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VALIDATIONBENCH_PROTOCOL } from "../../../../src/code-review/scoring";
import type { ValidationBenchRun } from "../../../../src/code-review/store";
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

test("run details show the soft budget and total, including unknown metering", () => {
  const run: ValidationBenchRun & {
    budgetUsd: number;
    totalCostUsd: number | null;
  } = {
    id: "budgeted",
    protocol: VALIDATIONBENCH_PROTOCOL,
    novelJudges: ["a", "b"],
    caseId: "c",
    createdAt: "2026-01-01",
    reviewer: "a",
    grader: "b",
    context: "agent",
    score: null,
    failure: "review",
    durationMs: 1000,
    latencyMs: 1000,
    reviewCostUsd: null,
    gradingCostUsd: null,
    budgetUsd: 1,
    totalCostUsd: 1.25,
  };
  const render = () =>
    renderToStaticMarkup(<ReviewResults cases={[]} runs={[run]} />);
  let html = render();
  expect(html).toContain("Soft Run Budget:");
  expect(html).toContain("$1.0000");
  expect(html).toContain("Total Run Cost:");
  expect(html).toContain("$1.2500");
  run.totalCostUsd = null;
  html = render();
  expect(html).toMatch(/Total Run Cost:<\/dt><dd>Unknown<\/dd>/);
});
