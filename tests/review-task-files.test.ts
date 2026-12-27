import { expect, test } from "bun:test";
import { queueReviewPreview } from "../src/api/routes/review-previews.js";
import { reviewTaskFiles } from "../src/code-review/snapshot/harbor.js";

test("legacy review cases still show private evidence but no runnable verifier", async () => {
  const point = { repository: "org/example", baseSha: "a".repeat(40), headSha: "b".repeat(40) };
  const snapshot = {
    point,
    files: new Map([["cache.ts", Buffer.from("return stale")]]),
    modes: new Map(),
    diff: "+return stale",
  };
  const seed = {
    ...point,
    bugs: [
      {
        id: "bug",
        path: "cache.ts",
        line: 1,
        mechanism: "expired",
        impact: "stale",
        evidence: "missing check",
      },
    ],
  };
  const preview = await reviewTaskFiles(seed, snapshot);
  expect(preview.map(({ path }) => path)).toEqual(["environment/review.diff", "tests/bugs.json"]);
  expect(preview[0]?.text).toBe(snapshot.diff);
  expect(preview[1]?.text && JSON.parse(preview[1].text)).toEqual(seed.bugs);
});

test("repeated task opens share the pending load and a failed preview releases the queue", async () => {
  const calls: string[] = [];
  const load = async () => {
    calls.push("a");
    throw new Error("snapshot failed");
  };
  const first = queueReviewPreview(1, "a", load);
  expect(queueReviewPreview(1, "a", load)).toBe(first);
  const next = queueReviewPreview(1, "b", async () => {
    calls.push("b");
    return [];
  });
  await expect(first).rejects.toThrow("snapshot failed");
  expect(await next).toEqual([]);
  expect(calls).toEqual(["a", "b"]);
  expect(await queueReviewPreview(1, "a", async () => [])).toEqual([]);
});
