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

test("soft run budget gates every serial request and permits only one-call overshoot", async () => {
  const calls: string[] = [];
  const reviewer = async () => {
    calls.push("reviewer");
    return { text: JSON.stringify({ findings: [claim] }), costUsd: 0.6 };
  };
  const first = async (prompt: string) => {
    calls.push(prompt.startsWith("Match") ? "match" : "novel-1");
    return {
      text: prompt.startsWith("Match") ? decisions(known(0)) : decisions(verdict(0, "P1")),
      costUsd: 0.3,
    };
  };
  const second = async () => {
    calls.push("novel-2");
    return { text: decisions(verdict(0, "P1")), costUsd: 0.1 };
  };
  const attempt = await reviewAttempt({ ...metadata, budgetUsd: 0.8 }, seed, snapshot, reviewer, [
    first,
    second,
  ]);
  expect(calls).toEqual(["reviewer", "match"]);
  expect(attempt).toMatchObject({
    score: null,
    failure: "grading",
    budgetUsd: 0.8,
    reviewCostUsd: 0.6,
    gradingCostUsd: 0.3,
  });
  expect(attempt.totalCostUsd).toBeCloseTo(0.9);

  const uncapped = await reviewAttempt(
    { id: metadata.id, reviewer: metadata.reviewer, novelJudges: metadata.novelJudges },
    seed,
    snapshot,
    reviewer,
    [first, second],
  );
  expect(uncapped.score).not.toBeNull();
  expect(uncapped.totalCostUsd).toBeCloseTo(1.3);
  expect(uncapped.budgetUsd).toBeUndefined();
});

test("unknown metering stops the run before another prompt or judge", async () => {
  const calls: string[] = [];
  const attempt = await reviewAttempt(
    metadata,
    seed,
    snapshot,
    async () => {
      calls.push("reviewer");
      return { text: JSON.stringify({ findings: [claim] }), costUsd: null };
    },
    [
      async () => {
        calls.push("match");
        return { text: decisions(known(0, "known-critical")), costUsd: 0.1 };
      },
      unexpected,
    ],
  );
  expect(calls).toEqual(["reviewer"]);
  expect(attempt).toMatchObject({
    score: null,
    failure: "review",
    reviewCostUsd: null,
    totalCostUsd: null,
  });
});

test("reviewer, match and both blind judges never have concurrent requests", async () => {
  let inFlight = 0;
  let maximum = 0;
  const complete = async (text: string) => {
    inFlight++;
    maximum = Math.max(maximum, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    return { text, costUsd: 0.1 };
  };
  const attempt = await reviewAttempt(
    { ...metadata, budgetUsd: 2 },
    seed,
    snapshot,
    () => complete(JSON.stringify({ findings: [claim] })),
    [
      (prompt) =>
        complete(prompt.startsWith("Match") ? decisions(known(0)) : decisions(verdict(0, "P1"))),
      () => complete(decisions(verdict(0, "P1"))),
    ],
  );
  expect(attempt.score).not.toBeNull();
  expect(maximum).toBe(1);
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
