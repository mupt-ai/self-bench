import { expect, test } from "bun:test";
import type { ReleasePreview } from "./api";
import { cohortCounts, defaultCohort, selectionOf } from "./selection";

const setting = (key: string, coverage: number[]) =>
  ({
    key,
    id: key,
    catalogId: key,
    modelName: key,
    label: key,
    harness: "codex",
    reasoningLevel: "high",
    provider: "openai",
    signIn: "api-key",
    custom: false,
    coverage,
    ticked: false,
  }) as const;

// t0 and t1 were in the current release, t2 is new, t3 is returning; t9 was removed. No setting
// passed t2.
const preview: ReleasePreview = {
  fingerprint: "f".repeat(64),
  tasks: [
    { key: "t0", runId: "gen", taskId: "t0", difficulty: "easy", status: "released" },
    { key: "t1", runId: "gen", taskId: "t1", difficulty: "easy", status: "released" },
    { key: "t2", runId: "gen", taskId: "t2", difficulty: "easy", status: "new", unsolved: 3 },
    { key: "t3", runId: "gen", taskId: "t3", difficulty: "easy", status: "returning" },
  ],
  removed: [{ key: "t9", runId: "gen", taskId: "t9", state: "rejected" }],
  unrun: 0,
  settings: [setting("a", [0, 1, 2, 3]), setting("b", [0, 1, 2]), setting("c", [0, 1])],
};

test("the task set is every task all ticked settings ran", () => {
  expect(selectionOf(preview, new Set(["a"])).tasks).toEqual([0, 1, 2, 3]);
  expect(selectionOf(preview, new Set(["a", "b"])).tasks).toEqual([0, 1, 2]);
  expect(selectionOf(preview, new Set(["a", "b", "c"])).tasks).toEqual([0, 1]);
  expect(selectionOf(preview, new Set()).tasks).toEqual([]);
});

test("added tasks are labelled new or returning; removed ones count as left out", () => {
  const selection = selectionOf(preview, new Set(["a"]));
  expect(selection.added).toEqual({ new: 1, returning: 1 });
  expect(selection.droppedFromCurrent).toBe(1);
});

test("unsolved tasks are flagged only while they are in the task set", () => {
  expect(selectionOf(preview, new Set(["a"])).unsolved).toEqual([2]);
  expect(selectionOf(preview, new Set(["a", "c"])).unsolved).toEqual([]);
});

test("fixed cohort keeps the task set pinned when adding a partial setting", () => {
  expect(defaultCohort(preview)).toBe("current");
  const allFixed = selectionOf(preview, new Set(["a", "c"]), "all");
  expect(allFixed.mode).toBe("fixed");
  expect(allFixed.tasks).toEqual([0, 1, 2, 3]);
  expect(allFixed.partialSettings).toBe(1);

  const currentFixed = selectionOf(preview, new Set(["a", "c"]), "current");
  expect(currentFixed.mode).toBe("fixed");
  expect(currentFixed.tasks).toEqual([0, 1]);
  expect(currentFixed.partialSettings).toBe(0);

  expect(
    cohortCounts(
      { ...setting("c", [0]), attempted: [0, 1, 2], errors: [1], unpriced: [2] },
      new Set([0, 1, 2, 3]),
    ),
  ).toEqual({ graded: 1, attempted: 3, errors: 1, unpriced: 1 });
});
