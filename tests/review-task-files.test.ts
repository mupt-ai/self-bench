import { expect, test } from "bun:test";
import { queueReviewDiff } from "../src/api/routes/review-previews.js";
import { reviewTaskFiles } from "../src/code-review/snapshot/harbor.js";

test("legacy review cases still show private evidence but no runnable verifier", async () => {
  const diff = "+return stale";
  const seed = {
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
  const preview = reviewTaskFiles(seed, diff);
  expect(preview.map(({ path }) => path)).toEqual(["environment/review.diff", "tests/bugs.json"]);
  expect(preview[0]?.text).toBe(diff);
  expect(preview[1]?.text && JSON.parse(preview[1].text)).toEqual(seed.bugs);
});

test("repeated task opens share the pending load and a failed preview releases the queue", async () => {
  const calls: string[] = [];
  const load = async () => {
    calls.push("a");
    throw new Error("snapshot failed");
  };
  const first = queueReviewDiff(1, "a", load);
  expect(queueReviewDiff(1, "a", load)).toBe(first);
  const next = queueReviewDiff(1, "b", async () => {
    calls.push("b");
    return "b";
  });
  await expect(first).rejects.toThrow("snapshot failed");
  expect(await next).toBe("b");
  expect(calls).toEqual(["a", "b"]);
  expect(await queueReviewDiff(1, "a", async () => "a")).toBe("a");
});
