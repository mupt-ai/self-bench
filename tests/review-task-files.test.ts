import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueReviewPreview } from "../src/api/routes/review-previews.js";
import { buildReviewDataset, reviewTaskFiles } from "../src/code-review/snapshot/harbor.js";
import { extractRegularArchive } from "../src/lib/archive.js";

test("review viewer shows the exported Harbor task without exposing archive bytes", async () => {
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
  const root = await mkdtemp(join(tmpdir(), "review-files-"));
  try {
    const archive = join(root, "dataset.tar.gz");
    await writeFile(archive, await buildReviewDataset(seed, snapshot));
    await extractRegularArchive(archive, root);
    const slug = (await readdir(root)).find((name) => name.startsWith("review-"));
    if (!slug) throw new Error("missing task");
    const preview = await reviewTaskFiles(seed, snapshot);
    expect(preview).toHaveLength(11);
    for (const file of preview) {
      const actual = await readFile(join(root, slug, file.path));
      expect(file.sizeBytes).toBe(actual.length);
      expect(file.text).toBe(
        file.path === "environment/repo.tar.gz" ? undefined : actual.toString(),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
