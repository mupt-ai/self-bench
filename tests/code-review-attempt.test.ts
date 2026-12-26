import { expect, test } from "bun:test";
import { reviewAttempt } from "../src/code-review/attempt.js";
import { parseReview, type ReviewFinding } from "../src/code-review/grading/index.js";
import { aggregateValidationBench, VALIDATIONBENCH_PROTOCOL } from "../src/code-review/scoring.js";
import type { ReviewRun } from "../src/code-review/store.js";
import {
  claim,
  decisions,
  known,
  metadata,
  seed,
  snapshot,
  unexpected,
  verdict,
} from "./code-review-scoring-fixture.js";

test("malformed reviewer output is not an empty review and never reaches judges", async () => {
  for (const raw of [
    "",
    '{"findings":[],"extra":true}',
    '{"findings":[{"path":"../bad"}]}',
    JSON.stringify({ findings: Array.from({ length: 21 }, () => claim) }),
  ]) {
    expect(() => parseReview(raw)).toThrow();
    const attempt = await reviewAttempt(
      metadata,
      seed,
      snapshot,
      async () => ({ text: raw, costUsd: 0.1 }),
      [unexpected, unexpected],
    );
    expect(attempt).toMatchObject({
      protocol: VALIDATIONBENCH_PROTOCOL,
      score: null,
      failure: "invalid_response",
      reviewCostUsd: 0.1,
      gradingCostUsd: 0,
    });
  }
});

test("attempt aggregation weights raw opportunities, does not pick best attempt or coerce failed and legacy rows", async () => {
  const submit = (findings: ReviewFinding[]) => async () => ({
    text: JSON.stringify({ findings }),
    costUsd: 0.125,
  });
  const judge = (text: string) => async () => ({ text, costUsd: 0.25 });
  const scored = await reviewAttempt(metadata, seed, snapshot, submit([claim]), [
    judge(decisions(known(0, "known-critical"))),
    unexpected,
  ]);
  const empty = await reviewAttempt({ ...metadata, id: "empty" }, seed, snapshot, submit([]), [
    unexpected,
    unexpected,
  ]);
  const miss = await reviewAttempt(
    { ...metadata, id: "miss" },
    seed,
    snapshot,
    submit([claim, claim]),
    [
      async (prompt) => ({
        text: prompt.startsWith("Match")
          ? decisions(known(0), known(1))
          : decisions(verdict(0, null), verdict(1, null)),
        costUsd: 0.25,
      }),
      judge(decisions(verdict(0, null), verdict(1, null))),
    ],
  );
  expect(miss.gradingCostUsd).toBe(0.75);
  const failed = await reviewAttempt(
    { ...metadata, id: "failed" },
    seed,
    snapshot,
    submit([claim]),
    [judge("private judge failure"), unexpected],
  );
  expect(failed).toMatchObject({
    score: null,
    failure: "grading",
    reviewCostUsd: 0.125,
    gradingCostUsd: 0.25,
  });
  expect(JSON.stringify(failed)).not.toContain("private judge failure");
  const reviewFailure = await reviewAttempt(
    { ...metadata, id: "provider" },
    seed,
    snapshot,
    unexpected,
    [unexpected, unexpected],
  );
  const invalid = await reviewAttempt(
    { ...metadata, id: "invalid" },
    seed,
    snapshot,
    judge("malformed"),
    [unexpected, unexpected],
  );
  const legacy: ReviewRun = {
    ...metadata,
    id: "legacy",
    caseId: "old",
    grader: "old",
    context: "diff",
    gradingCostUsd: 0,
    durationMs: 100,
    createdAt: "2026-12-26",
    score: null,
    failure: "grading",
    latencyMs: 100,
    reviewCostUsd: null,
  };
  const aggregate = aggregateValidationBench([
    scored,
    empty,
    miss,
    failed,
    invalid,
    legacy,
    reviewFailure,
  ]);
  expect(aggregate).toMatchObject({
    attempts: 6,
    scored: 3,
    gradingFailures: 1,
    invalidResponses: 1,
    reviewFailures: 1,
    seriousFound: 1,
    seriousTotal: 6,
    creditedComments: 1,
    totalComments: 3,
    recall: 1 / 6,
    precision: 1 / 3,
  });
  expect(aggregate.f1).toBeCloseTo(2 / 9);
});
