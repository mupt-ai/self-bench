import { expect, test } from "bun:test";
import { addressedFeedback, comments } from "../src/code-review/history/comments.js";
import { excluded, GitHub } from "../src/code-review/history/github.js";

const date = (hour: number) => `2025-01-01T0${hour}:00:00Z`;
const commit = (sha: string, parent: string, hour: number) => ({
  sha,
  parents: [{ sha: parent }],
  commit: { committer: { date: date(hour) } },
});
const user = { type: "Bot", login: "automated-review[bot]" };
const path = "src/search.ts";
const reviewed = "return results[0].id";
const fixed = "return results[0]?.id";
const patch = (from: string, to: string) => `@@ -1 +1 @@\n-${from}\n+${to}`;
const change = (base: string, from: string, to: string) => ({
  status: "ahead",
  merge_base_commit: { sha: base },
  files: [
    { filename: path, status: "modified", patch: patch(from, to), additions: 1, deletions: 1 },
  ],
});

function history(squashed = false, revisedBase = "base", replacement = fixed) {
  const commits = squashed
    ? [commit("final", "base", 5)]
    : [
        commit("reviewed", "base", 1),
        commit("unrelated", "reviewed", 4),
        commit("final", "unrelated", 5),
      ];
  const pr = {
    number: 1,
    title: "Use the first search result",
    body: "**Security review:** not needed: search view",
    user: { login: "author", type: "User" },
    merged_at: date(6),
    merge_commit_sha: "merge",
    head: { sha: "final" },
    base: { sha: "base", ref: "main" },
    commits: commits.length,
    review_comments: 1,
  };
  const data: Record<string, unknown> = {
    "pulls/1/comments": [
      {
        id: 11,
        user,
        path,
        body: "This will crash if the results array is empty. Return undefined instead.",
        side: "RIGHT",
        original_line: 1,
        original_commit_id: "reviewed",
        pull_request_review_id: 12,
        created_at: date(2),
        updated_at: date(2),
        diff_hunk: patch("return results", reviewed),
      },
    ],
    "pulls/1/reviews": [
      { id: 12, state: "COMMENTED", submitted_at: date(3), commit_id: "reviewed" },
    ],
    "pulls/1/commits": commits,
    "pulls/1/files": change("base", "return results", replacement).files,
    "compare/base...merge": change("base", "return results", replacement),
    "commits/merge": commit("merge", "base", 6),
    "commits/reviewed": commit("reviewed", "base", 1),
    "compare/base...reviewed": change("base", "return results", reviewed),
    "compare/base...final": change(revisedBase, "return results", replacement),
    "compare/reviewed...final": change("reviewed", reviewed, replacement),
  };
  const fetchImpl = (async (url: string) => {
    const key = new URL(url).pathname.slice("/repos/o/r/".length);
    if (!(key in data)) throw Error(`unexpected ${key}`);
    return Response.json(data[key]);
  }) as unknown as typeof fetch;
  const api = new GitHub({ repository: "o/r", fetchImpl });
  return { api, pr };
}

test("dataset feedback retains provenance and compares through an intervening commit", async () => {
  const { api, pr } = history();
  await expect(comments(api, pr)).rejects.toThrow("No substantive");
  const result = await addressedFeedback(api, pr);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    headSha: "reviewed",
    baseSha: "base",
    proof: { reviewer: user, fixSha: "final" },
  });
});
test("a squashed review requires a shared base and real change to the reviewed addition", async () => {
  const { api, pr } = history(true);
  expect((await addressedFeedback(api, pr))[0]?.headSha).toBe("reviewed");
  await expect(addressedFeedback(history(true, "other").api, pr)).rejects.toThrow("different base");
  await expect(addressedFeedback(history(true, "base", reviewed).api, pr)).rejects.toThrow(
    "cosmetic",
  );
});
test("skip only the fixed negative template, never a substantive topic mention", () => {
  expect(excluded("**Security review:** not needed: display only")).toBe(false);
  expect(excluded("**Security review:** not needed: CVE")).toBe(true);
  expect(excluded("**Security review:** required")).toBe(true);
});
