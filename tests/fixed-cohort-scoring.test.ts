import { expect, test } from "bun:test";
import { bestAttempt, scoreCohort } from "../src/evaluation/scoring.js";
import { buildRelease, previewRelease, ReleaseRefused } from "../src/public/release-build.js";
import { membersOf } from "../src/public/release-groups.js";
import { resultsBySetting } from "../src/public/release-results.js";
import { approvedTasks, full, inputs, key, names, run } from "./support/release-fixture.js";

const context = {
  repository: { id: 70107786, fullName: "vercel/next.js" },
  publisher: { login: "acme", kind: "org" as const },
};
const keyOf = (model: string) => JSON.stringify([model, "codex", "default"]);

test("fixed-cohort release pins accuracy to the explicit cohort and reports attempted/graded/errors/unpriced", () => {
  const cohortNames = names(1, 5);
  const cohortKeys = cohortNames.map(key);
  const fullModel = run({
    model: "full",
    results: { t1: 1, t2: 1, t3: 1, t4: 0, t5: 0 },
  });
  // Partial model: t1 passed, t2 failed, t3 errored, t4 graded-but-unpriced, t5 unattempted.
  const partialModel = run({
    model: "partial",
    results: {
      t1: { rewards: { reward: 1 }, apiCostUsd: 2 },
      t2: { rewards: { reward: 0 }, apiCostUsd: 4 },
      t3: { status: "failed", error: "Sandbox crashed" },
      t4: { rewards: { reward: 1 }, modelVerified: true },
    },
  });
  delete partialModel.trials[3]?.apiCostUsd;

  const all = inputs({
    runs: [fullModel, partialModel],
    tasks: approvedTasks(cohortNames),
  });
  const preview = previewRelease(all);
  const partialPreview = preview.settings.find((setting) => setting.label === "PARTIAL");
  expect(partialPreview?.coverage.sort()).toEqual([0, 1]);
  expect(partialPreview?.attempted?.sort()).toEqual([0, 1, 2, 3]);
  expect(partialPreview?.errors).toEqual([2]);
  expect(partialPreview?.unpriced).toEqual([3]);

  // Baseline fixed-cohort release with just the full model.
  const baseline = buildRelease(all, [keyOf("full")], { ...context, tasks: cohortKeys });
  const baselineAccuracy = baseline.payload.settings[0]?.accuracy;
  expect(baselineAccuracy).toBe(60);

  // Adding the partial model over the same fixed cohort must NOT alter the full model's accuracy.
  const withPartial = buildRelease(all, [keyOf("full"), keyOf("partial")], {
    ...context,
    tasks: cohortKeys,
  });
  expect(withPartial.payload.cohortMode).toBe("fixed");
  expect(withPartial.payload.tasks).toBe(5);
  const fullScored = withPartial.payload.settings.find((s) => s.model.label === "FULL");
  const partialScored = withPartial.payload.settings.find((s) => s.model.label === "PARTIAL");
  expect(fullScored).toMatchObject({
    tasks: 5,
    passed: 3,
    attempted: 5,
    graded: 5,
    errors: 0,
    unpriced: 0,
    accuracy: baselineAccuracy,
  });
  expect(partialScored).toMatchObject({
    tasks: 5,
    passed: 1,
    attempted: 4,
    graded: 2,
    errors: 1,
    unpriced: 1,
    accuracy: 20, // 1 passed / 5 fixed cohort tasks, NOT 1/2 = 50%
    costPerTaskUsd: 3,
    costedTasks: 2,
  });
  // Only graded tasks are recorded in detail.results for partial settings.
  const partialDetail = (withPartial.detail.results as Record<string, Record<string, unknown>>)[
    keyOf("partial")
  ];
  expect(Object.keys(partialDetail ?? {}).sort()).toEqual([key("t1"), key("t2")].sort());

  // Shared `scoreCohort` matches `buildRelease` identically and exposes exact attempt refs.
  const bySetting = resultsBySetting([fullModel, partialModel]);
  const direct = bySetting.get(keyOf("partial"));
  if (!direct || !partialScored) throw new Error("Expected partial setting results");
  const scored = scoreCohort(cohortKeys, direct.results, direct.latest);
  expect(scored.accuracy).toBe(partialScored.accuracy);
  expect(scored.costPerTaskUsd).toBe(partialScored.costPerTaskUsd);
  expect(scored.attempts.map((a) => `${a.runId}:${a.taskId}`)).toEqual([
    `${partialModel.id}:t1`,
    `${partialModel.id}:t2`,
  ]);
});

test("fixed-cohort release refuses empty, unapproved, or completely ungraded cohorts", () => {
  const all = inputs({ runs: [full("a", ["t1", "t2"])], tasks: approvedTasks(["t1", "t2", "t3"]) });
  expect(() => buildRelease(all, [keyOf("a")], { ...context, tasks: [] })).toThrow(ReleaseRefused);
  expect(() => buildRelease(all, [keyOf("a")], { ...context, tasks: [key("unknown")] })).toThrow(
    ReleaseRefused,
  );
  expect(() => buildRelease(all, [keyOf("a")], { ...context, tasks: [key("t3")] })).toThrow(
    ReleaseRefused,
  );
  expect(() => buildRelease(all, [keyOf("a")], { ...context, cohortMode: "fixed" })).toThrow(
    ReleaseRefused,
  );
  expect(() =>
    buildRelease(all, [keyOf("a")], { ...context, tasks: [key("t1")], cohortMode: "intersection" }),
  ).toThrow(ReleaseRefused);
});

test("group member scoring pins each member's accuracy to the member's fixed cohort", () => {
  const cohort = [key("t1"), key("t2"), key("t3")];
  const owner = new Map<string, number>([
    [key("t1"), 1],
    [key("t2"), 1],
    [key("t3"), 2],
  ]);
  const members = membersOf(
    [
      { id: 1, fullName: "org/repo-a" },
      { id: 2, fullName: "org/repo-b" },
    ],
    owner,
    [{ id: "s1", key: "k1" }],
    { k1: { [key("t1")]: { pass: true, costUsd: 1 } } },
    cohort,
  );
  expect(members[0]).toMatchObject({
    tasks: 2,
    scores: { s1: { passed: 1, tasks: 2, accuracy: 50, costPerTaskUsd: 1, costedTasks: 1 } },
  });
  expect(members[1]).toMatchObject({
    tasks: 1,
    scores: { s1: { passed: 0, tasks: 1, accuracy: 0, costPerTaskUsd: 0, costedTasks: 0 } },
  });
});

test("queued or running retry supersedes an older failed attempt instead of counting as an error", () => {
  const failed = run({
    model: "m1",
    createdAt: "2026-09-01T00:00:00Z",
    results: {
      t1: { status: "failed", error: "Sandbox crashed", finishedAt: "2026-09-01T00:05:00Z" },
    },
  });
  const retrying = run({
    model: "m1",
    createdAt: "2026-09-02T00:00:00Z",
    results: { t1: { status: "running" } },
  });
  delete retrying.trials[0]?.finishedAt;

  // In either order, bestAttempt picks the in-progress retry over the older finished error.
  const failedTrial = failed.trials[0];
  const retryTrial = retrying.trials[0];
  if (!failedTrial || !retryTrial) throw new Error("Missing trials");
  const a = { run: failed, trial: failedTrial, index: 0 };
  const b = { run: retrying, trial: retryTrial, index: 0 };
  expect(bestAttempt([a, b])?.run.id).toBe(retrying.id);
  expect(bestAttempt([b, a])?.run.id).toBe(retrying.id);

  const bySetting = resultsBySetting([failed, retrying]);
  const entry = bySetting.get(keyOf("m1"));
  if (!entry) throw new Error("Missing setting");
  const scored = scoreCohort([key("t1")], entry.results, entry.latest);
  expect(scored).toMatchObject({ cohort: 1, attempted: 1, graded: 0, errors: 0, unpriced: 0 });

  // Among two finished non-eligible attempts, the one that finished later wins even if started earlier.
  const slowUnpriced = run({
    model: "m2",
    createdAt: "2026-09-01T00:00:00Z",
    results: {
      t1: { rewards: { reward: 1 }, modelVerified: true, finishedAt: "2026-09-01T00:10:00Z" },
    },
  });
  delete slowUnpriced.trials[0]?.apiCostUsd;
  const quickError = run({
    model: "m2",
    createdAt: "2026-09-01T00:05:00Z",
    results: { t1: { status: "failed", error: "OOM", finishedAt: "2026-09-01T00:07:00Z" } },
  });
  const m2 = resultsBySetting([slowUnpriced, quickError]).get(keyOf("m2"));
  if (!m2) throw new Error("Missing m2");
  expect(scoreCohort([key("t1")], m2.results, m2.latest)).toMatchObject({
    cohort: 1,
    attempted: 1,
    graded: 0,
    errors: 0,
    unpriced: 1,
  });

  // Leftover failed trials without trial.finishedAt fall back to run.finishedAt.
  const interrupted = run({
    model: "m3",
    createdAt: "2026-09-01T00:00:00Z",
    results: { t1: { status: "failed", error: "Interrupted" } },
  });
  interrupted.finishedAt = "2026-09-01T00:20:00Z";
  delete interrupted.trials[0]?.finishedAt;
  const earlierUnpriced = run({
    model: "m3",
    createdAt: "2026-09-01T00:05:00Z",
    results: {
      t1: { rewards: { reward: 1 }, modelVerified: true, finishedAt: "2026-09-01T00:10:00Z" },
    },
  });
  delete earlierUnpriced.trials[0]?.apiCostUsd;
  const m3 = resultsBySetting([interrupted, earlierUnpriced]).get(keyOf("m3"));
  if (!m3) throw new Error("Missing m3");
  expect(scoreCohort([key("t1")], m3.results, m3.latest)).toMatchObject({
    cohort: 1,
    attempted: 1,
    graded: 0,
    errors: 1,
    unpriced: 0,
  });
});
