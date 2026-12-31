import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewCase } from "../src/code-review/history/index.js";
import { inspectAndAnswer, runReview } from "../src/code-review/runner.js";
import {
  materializeReviewSnapshot,
  reviewDiff,
  withReviewChange,
  withReviewSnapshot,
} from "../src/code-review/snapshot/index.js";

async function fixture(root: string) {
  const cwd = join(root, "source");
  await mkdir(cwd);
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  }
  git("init", "--quiet", "--template=");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", "https://remote-canary.invalid/");
  function commit(message: string) {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  await writeFile(join(cwd, "price.ts"), "return price\n");
  const baseSha = commit("base-canary");
  await writeFile(join(cwd, "price.ts"), "return price + fee\n");
  await writeFile(join(cwd, ".gitattributes"), "price.ts export-ignore\nmessage export-subst\n");
  await writeFile(join(cwd, "message"), "$Format:%B$");
  await writeFile(join(cwd, "binary"), Buffer.from([0, 255, 0]));
  await symlink("price.ts", join(cwd, "alias"));
  const headSha = commit("comment-canary");
  await writeFile(join(cwd, "price.ts"), "return price + (fee ?? 0) // fix-canary\n");
  await writeFile(join(cwd, "later"), "later-canary");
  const future = commit("future-canary");
  git("tag", "future-tag-canary");
  git("replace", headSha, future);
  const seed: ReviewCase = {
    id: "seed-canary",
    source: "comment",
    pullNumber: 1,
    confidence: "high",
    repository: "private/repository-canary",
    baseSha,
    headSha,
    provenance: [{ fixSha: future, fixPullNumber: 2, method: "replacement" }],
    bugs: [
      {
        id: "private-canary",
        path: "price.ts",
        line: 1,
        mechanism: "missing fee",
        impact: "NaN",
        evidence: "comment-canary",
      },
    ],
  };
  return { seed, localRepo: cwd };
}
test("review snapshot is only the exact pair of commits, never a checkout, history or grader", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-canary-"));
  try {
    const { seed, localRepo } = await fixture(root);
    const snapshot = await materializeReviewSnapshot(seed, { localRepo });
    expect(snapshot.diff).toContain("-return price\n+return price + fee");
    expect(snapshot.files.get("binary")).toEqual(Buffer.from([0, 255, 0]));
    expect(snapshot.files.get("message")?.toString()).toBe("$Format:%B$");
    expect(snapshot.files.get("price.ts")?.toString()).toBe("return price + fee\n");
    expect(snapshot.files.has("later")).toBe(false);
    await expect(
      materializeReviewSnapshot({ ...seed, headSha: "HEAD" }, { localRepo }),
    ).rejects.toThrow("Invalid review");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("the reviewer has three bounded reads and never sees private or later evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-tools-"));
  try {
    const { seed, localRepo } = await fixture(root);
    const snapshot = await materializeReviewSnapshot(seed, { localRepo });
    const calls = [
      { tool: "read", path: "price.ts" },
      { tool: "search", query: "price" },
      { tool: "read", path: "../tests/bugs.json" },
      { findings: [] },
    ];
    const prompts: string[] = [];
    const answer = await runReview(snapshot, async (prompt) => {
      prompts.push(prompt);
      return { costUsd: null, text: JSON.stringify(calls.shift()) };
    });
    expect(answer).toBe('{"findings":[]}');
    expect(prompts).toHaveLength(4);
    const log = prompts.join("\n");
    expect(log).not.toContain("-canary");
    expect(log).not.toContain(seed.provenance[0]?.fixSha ?? "");
    const last = prompts.at(-1) ?? "";
    expect(last).toContain("1: return price + fee");
    expect(last).toContain("price.ts:1 return price + fee");
    expect(last).toContain("Not a text file");
    expect(last).toContain("Return the final answer");
    // Each judge gets a fresh snapshot session, not the reviewer's tool transcript.
    await inspectAndAnswer(
      snapshot,
      "fresh judge",
      async (prompt) => {
        expect(prompt).not.toContain("Not a text file");
        return { text: "done", costUsd: null };
      },
      2,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scoped blob access isolates duplicate content, does not follow links and closes on error", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-spool-"));
  try {
    const { seed, localRepo } = await fixture(root);
    let late: () => Buffer | undefined = () => undefined;
    await expect(
      withReviewSnapshot(seed, { localRepo }, async ({ files }) => {
        late = () => files.get("price.ts");
        expect(files.get("alias")?.toString()).toBe("price.ts");
        expect(files.has("later")).toBe(false);
        expect(files.get("../review.blobs")).toBeUndefined();
        files.get("price.ts")?.fill(0);
        expect(late()?.toString()).toBe("return price + fee\n");
        throw new Error("cancelled");
      }),
    ).rejects.toThrow("cancelled");
    expect(late).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a change without its repository has the same diff and reads only bounded head files", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-change-"));
  try {
    const { seed, localRepo } = await fixture(root);
    const { diff } = await materializeReviewSnapshot(seed, { localRepo });
    expect(await reviewDiff(seed, { localRepo })).toBe(diff);
    let late: () => Promise<unknown> = async () => undefined;
    await withReviewChange(seed, { localRepo }, async (change) => {
      expect(change.diff).toBe(diff);
      expect((await change.read("price.ts", 1024))?.toString()).toBe("return price + fee\n");
      expect((await change.read("alias", 1024))?.toString()).toBe("price.ts");
      expect(await change.read("price.ts", 5)).toBeUndefined();
      expect(await change.read("later", 1024)).toBeUndefined();
      expect(await change.read("../source/later", 1024)).toBeUndefined();
      late = () => change.read("price.ts", 1024);
    });
    await expect(late()).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review reads and search results do not forward credential files or known secret patterns", async () => {
  const key = ["ghp", "A".repeat(24)].join("_");
  const point = { repository: "fixture/example", baseSha: "a".repeat(40), headSha: "b".repeat(40) };
  const diff = "diff --git a/src.ts b/src.ts\n--- a/src.ts\n+++ b/src.ts\n@@ -0,0 +1 @@\n+test();";
  const files = new Map([
    ["config/auth.json", Buffer.from("opaque secret fields")],
    ["src.ts", Buffer.from(`const credentials = "${key}";`)],
  ]);
  const snapshot = { point, diff, files, modes: new Map() };
  const requests = [
    { tool: "list" },
    { tool: "read", path: "src.ts" },
    { tool: "search", query: "credentials" },
    { findings: [] },
  ];
  await runReview(snapshot, async (prompt) => {
    expect(prompt).not.toContain(key);
    expect(prompt).not.toContain("config/auth.json");
    expect(prompt).not.toContain("opaque secret fields");
    return { text: JSON.stringify(requests.shift()), costUsd: null };
  });
  expect(requests).toHaveLength(0);
  const unexpected = async () => {
    throw new Error("Model should not receive this patch");
  };
  expect(() => runReview({ ...snapshot, diff: `${diff}\n+${key}` }, unexpected)).toThrow(
    "possible credentials",
  );
  expect(() =>
    runReview({ ...snapshot, diff: diff.replaceAll("src.ts", "config/auth.json") }, unexpected),
  ).toThrow("possible credentials");
});
