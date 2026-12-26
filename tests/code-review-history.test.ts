import { expect, test } from "bun:test";
import { discoverFollowups, mineFollowup } from "../src/code-review/history/followups.js";
import { GitHub } from "../src/code-review/history/github.js";

const repository = "example/project";
const final = "a".repeat(40);
const fork = "b".repeat(40);
const landing = "c".repeat(40);
const merged = "d".repeat(40);
const fixed = "e".repeat(40);
const fixHead = "f".repeat(40);
const original = {
  number: 7,
  title: "Compute item value",
  body: "",
  user: { type: "User" },
  commits: 2,
  merged_at: "2026-07-04T00:00:00Z",
  merge_commit_sha: merged,
  base: { sha: "0".repeat(40), ref: "main" },
  head: { sha: final },
};
const fix = {
  ...original,
  number: 30,
  title: "Fix null item crash",
  body: "Regression introduced by #7",
  merged_at: "2026-07-05T00:00:00Z",
  merge_commit_sha: fixed,
  head: { sha: fixHead },
};
const patch = (body: string) => ({
  filename: "src/items.ts",
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: `@@ -3 +3 @@\n${body}`,
});
const originalPatch = patch("-return item?.value\n+return item.value");
const fixPatch = patch("-return item.value\n+return item?.value");
const compare = (base: string, files = [fixPatch]) => ({
  status: "ahead",
  merge_base_commit: { sha: base },
  files,
});
const routes: Record<string, unknown> = {
  "pulls/7": original,
  "pulls/30": fix,
  [`commits/${fixed}`]: { parents: [{ sha: merged }, { sha: fixHead }] },
  [`commits/${merged}`]: { parents: [{ sha: landing }, { sha: final }] },
  [`compare/${merged}...${fixed}`]: compare(merged),
  [`compare/${landing}...${final}`]: compare(fork, [originalPatch]),
  [`compare/${landing}...${merged}`]: compare(landing, [originalPatch]),
  [`commits/${merged}/pulls`]: [original],
  commits: [{ sha: merged }],
};

function api(overrides: Record<string, unknown> = {}) {
  return new GitHub({
    repository,
    fetchImpl: (async (input: string) => {
      const url = new URL(input);
      const endpoint = url.pathname.replace(`/repos/${repository}/`, "");
      const search = url.searchParams.get("q")?.match(/(fix|revert|regression) in:title/)?.[1];
      const key = search ?? endpoint;
      const data = { ...routes, ...overrides }[key];
      if (!data) throw new Error(`Unexpected fixture request: ${key}`);
      return Response.json(data);
    }) as typeof fetch,
  });
}

test("mixed follow-up discovery deduplicates candidates and excludes out-of-scope changes", async () => {
  const listing = (items: (typeof fix)[]) => ({ incomplete_results: false, items });
  const history = api({
    fix: listing([fix, { ...fix, number: 51 }]),
    revert: listing([{ ...fix, number: 72, title: "Revert change" }]),
    regression: listing([fix, { ...fix, number: 79, title: "Fix security issue" }]),
  });
  expect(await discoverFollowups(history, repository, 3)).toEqual([30, 72, 51]);
});

test("linked fix, ancestry fallback and commit revert resolve to the final pre-merge head", async () => {
  const linked = await mineFollowup(api(), repository, 30);
  expect(linked).toMatchObject({
    pullNumber: 7,
    baseSha: fork,
    headSha: final,
    proof: { fixPullNumber: 30, fixSha: fixed, method: "follow-up-fix" },
  });
  expect(linked.patch).toContain(fixPatch.patch);
  const unlinked = await mineFollowup(api({ "pulls/30": { ...fix, body: null } }), repository, 30);
  expect(unlinked.headSha).toBe(final);
  const reverted = await mineFollowup(
    api({
      "pulls/30": { ...fix, title: "Revert item change", body: `This reverts commit ${merged}.` },
    }),
    repository,
    30,
  );
  expect(reverted.proof.method).toBe("revert");
  expect(reverted.baseSha).toBe(fork);
});

test("unsafe scope, ambiguous attribution and incomplete history are not candidate evidence", async () => {
  for (const [overrides, reason] of [
    [{ "pulls/30": { ...fix, body: "Introduced by example/other#7" } }, "Cross-repository"],
    [{ "pulls/30": { ...fix, body: "Regression introduced by #7 or #8" } }, "Conflicting"],
    [{ "pulls/7": { ...original, base: { ref: "another-branch" } } }, "Inconsistent"],
    [
      {
        [`compare/${merged}...${fixed}`]: compare(merged, [
          { ...fixPatch, patch: undefined } as unknown as typeof fixPatch,
        ]),
      },
      "patch",
    ],
    [{ "pulls/30": { ...fix, title: "Fix vulnerability" } }, "Out of scope"],
  ] as const)
    await expect(mineFollowup(api(overrides), repository, 30)).rejects.toThrow(reason);
});

test("a full tenth GitHub page is complete only if the eleventh is empty", async () => {
  const all = [...Array(10)].map((_, i) => [`comments:${i + 1}`, Array(100).fill(1)] as const);
  for (const extra of [[], [1]]) {
    const history = new GitHub({
      repository,
      fetchImpl: (async (url: string) =>
        Response.json(
          new URL(url).searchParams.get("page") === "11" ? extra : all[0]?.[1],
        )) as typeof fetch,
    });
    if (extra.length) await expect(history.all("comments")).rejects.toThrow("pagination limit");
    else expect(await history.all("comments")).toHaveLength(1000);
  }
});
