import { expect, setSystemTime, test } from "bun:test";
import { discoverFixes } from "../src/code-review/history/discovery.js";
import { readFix } from "../src/code-review/history/fix.js";
import { GitHub } from "../src/code-review/history/github.js";
import { traceFix } from "../src/code-review/history/trace.js";
import type { GenerationReviewer } from "../src/code-review/validation/generate.js";

const repository = "example/project";
const [final, fork, landing, merged, fixed, fixHead, unrelated] = [..."abcdef9"].map((c) =>
  c.repeat(40),
) as [string, string, string, string, string, string, string];
const original = {
  number: 7,
  title: "Compute item value",
  body: "",
  merged_at: "2026-07-04T00:00:00Z",
  merge_commit_sha: merged,
  changed_files: 1,
  base: { ref: "main" },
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
const file = (filename: string, patch?: string) => ({ filename, patch });
const fixFile = file("src/items.ts", "@@ -3 +3 @@\n-return item.value\n+return item?.value");
const compare = (base: string, files = [fixFile]) => ({ merge_base_commit: { sha: base }, files });
const commit = (sha: string, message: string) => ({
  sha,
  commit: { message, committer: { date: "2026-07-04T00:00:00Z" } },
});
const routes: Record<string, unknown> = {
  "pulls/7": original,
  "pulls/8": { ...original, number: 8, title: "Rename items", merge_commit_sha: unrelated },
  "pulls/30": fix,
  "pulls/7/files": [file("src/items.ts", "@@ -3 +3 @@\n-return item?.value\n+return item.value")],
  "pulls/8/files": [file("src/items.ts", "@@ -1 +1 @@\n-const a = 1\n+const b = 1")],
  [`commits/${fixed}`]: { parents: [{ sha: merged }] },
  [`commits/${merged}`]: { parents: [{ sha: landing }] },
  [`commits/${unrelated}`]: { parents: [{ sha: landing }] },
  [`compare/${merged}...${fixHead}`]: compare(merged),
  [`compare/${landing}...${final}`]: compare(fork),
  [`commits/${merged}/pulls`]: [original],
  [`commits/${unrelated}/pulls`]: [{ ...original, number: 8, merge_commit_sha: unrelated }],
  commits: [commit(unrelated, "Rename items (#8)"), commit(merged, "Compute item value (#7)")],
  graphql: {
    data: {
      repository: {
        object: {
          blame: {
            ranges: [
              {
                startingLine: 1,
                endingLine: 9,
                commit: { oid: unrelated, messageHeadline: "Rename items", committedDate: "2026" },
              },
            ],
          },
        },
      },
    },
  },
};

/** GitHub with only the routes above, so an unplanned history read fails the test. */
function api(overrides: Record<string, unknown> = {}) {
  return new GitHub({
    repository,
    fetchImpl: (async (input: string) => {
      const url = new URL(input);
      const query = url.searchParams.get("q")?.split("is:merged ")[1];
      const key = query ?? url.pathname.replace(`/repos/${repository}/`, "").replace(/^\//, "");
      const data = { ...routes, ...overrides }[key];
      return data ? Response.json(data) : new Response("", { status: query ? 500 : 404 });
    }) as typeof fetch,
  });
}

/** Models that give scripted answers, one list each, and record what they were asked. */
function models(...scripts: unknown[][]) {
  const asked: { role: string; evidence: string }[] = [];
  const reviewers: GenerationReviewer[] = scripts.map((script, i) => ({
    model: `vendor-${i}/model`,
    async complete(_instructions, evidence, role) {
      asked.push({ role, evidence: JSON.stringify(evidence) });
      if (!script.length) throw new Error(`Unexpected question for model ${i}`);
      return JSON.stringify(script.shift());
    },
  }));
  return { asked, reviewers };
}
async function trace(history: GitHub, ...scripts: unknown[][]) {
  const { asked, reviewers } = models(...scripts);
  const lead = await traceFix(history, await readFix(history, repository, 30), reviewers);
  return { asked, lead };
}

test("reverts and named causes are read before other fixes, once each and without security work", async () => {
  const listing = (...items: object[]) => ({ incomplete_results: false, items });
  const history = api({
    "revert in:title": listing({ ...fix, number: 72 }, { ...fix, number: 73 }),
    '"This reverts commit" in:body': listing({ ...fix, number: 72 }),
    '("regression from" OR "introduced by" OR "broken by" OR "regressed") in:body': listing(
      { ...fix, number: 51 },
      { ...fix, number: 79, title: "Fix security issue" },
    ),
    "(fix OR bug OR broken OR crash) in:title": listing(
      { ...fix, number: 90 },
      { ...fix, number: 51 },
    ),
    "label:bug": listing(),
  });
  expect(await discoverFixes(history, repository)).toEqual([72, 51, 73, 90]);
});

test("a cause named by number or reverted commit is pinned at its final head and fork point", async () => {
  const pinned = { pullNumber: 7, baseSha: fork, headSha: final };
  const named = await trace(api(), [{ fix: true, original: 7 }]);
  expect(named.lead).toMatchObject({
    ...pinned,
    proof: { fixPullNumber: 30, fixSha: fixed, method: "follow-up-fix" },
  });
  const revert = { ...fix, title: "Revert item change", body: `This reverts commit ${merged}.` };
  const reverted = await trace(api({ "pulls/30": revert }), [{ fix: true, original: 7 }]);
  expect(reverted.lead).toMatchObject({ ...pinned, proof: { method: "revert" } });
});

test("a large fix with unreadable or sensitive files is still traced, sharing only the rest", async () => {
  const files = [
    file("logo.png"),
    file(".env", "@@ -1 +1 @@\n+MODE=1"),
    file("src/auth.ts", "@@ -1 +1 @@\n+// closes a CSRF hole"),
    fixFile,
    file("src/table.ts", `@@ -1 +1 @@\n+${"x".repeat(40_000)}`),
  ];
  const { lead } = await trace(
    api({
      "pulls/30": { ...fix, changed_files: files.length },
      [`compare/${merged}...${fixHead}`]: compare(merged, files),
    }),
    [{ fix: true, original: 7 }],
  );
  expect(lead.patch).toContain("return item?.value");
  expect(lead.patch).toContain("[Rest of the change not shown]");
  expect(lead.patch).not.toMatch(/logo|MODE|CSRF/);
});

test("an unnamed cause needs every model to find the same pull request after reading it", async () => {
  const history = () => api({ "pulls/30": { ...fix, body: null } });
  const screen = { fix: true, original: null };
  const show = { tool: "show", commit: merged };
  const finds = () => [show, { original: 7 }];
  const { asked, lead } = await trace(
    history(),
    [screen, { tool: "history", path: "src/items.ts" }, ...finds()],
    finds(),
    finds(),
  );
  expect(lead.pullNumber).toBe(7);
  // The blamed commit is offered as a suspect; the history lookup is what leads to the real one.
  expect(asked[1]?.evidence).toContain(unrelated);
  expect(asked[1]?.evidence).not.toContain(merged);
  expect(asked[2]?.evidence).toContain(merged);

  const other = [{ tool: "show", commit: unrelated }, { original: 8 }];
  await expect(trace(history(), [screen, ...finds()], finds(), other)).rejects.toThrow(
    "did not agree",
  );
  // A guess about a pull request it never read is not an answer, and ends the search early.
  await expect(trace(history(), [screen, { original: 7 }], [], [])).rejects.toThrow(
    "No original pull request found",
  );
});

test("a slow search gives up on its own before the API request would be cut off", async () => {
  const { asked, reviewers } = models([
    { fix: true, original: null },
    ...Array(5).fill({ tool: "history", path: "src/items.ts" }),
  ]);
  const slow = reviewers.map((reviewer) => ({
    ...reviewer,
    complete: (...question: Parameters<GenerationReviewer["complete"]>) => {
      setSystemTime(Date.now() + 180_000);
      return reviewer.complete(...question);
    },
  }));
  const history = api({ "pulls/30": { ...fix, body: null } });
  const started = Date.now();
  try {
    await expect(traceFix(history, await readFix(history, repository, 30), slow)).rejects.toThrow(
      "took too long",
    );
    expect(asked).toHaveLength(4);
    expect(Date.now() - started).toBeLessThan(15 * 60_000);
  } finally {
    setSystemTime();
  }
});

test("changes that cannot be a fix or its cause are rejected with the reason", async () => {
  for (const [overrides, answer, reason] of [
    [{}, { fix: false, original: null }, "Does not correct a bug"],
    [{ "pulls/30": { ...fix, title: "Fix vulnerability" } }, undefined, "Security-related"],
    [{ "pulls/30": { ...fix, merged_at: null } }, undefined, "Not a merged"],
    [{ "pulls/7": { ...original, changed_files: 4 } }, { fix: true, original: 7 }, "in full"],
  ] as const)
    await expect(trace(api(overrides), answer ? [answer] : [])).rejects.toThrow(reason);
});

test("only earlier merged pull requests of the same repository and branch count as mentioned", async () => {
  const body = "Introduced by other/project#7, after #8, #30 and #404. See #7.";
  const read = async (overrides: Record<string, unknown>) =>
    (await readFix(api({ "pulls/30": { ...fix, body }, ...overrides }), repository, 30)).mentioned;
  expect((await read({})).map((pr) => pr.number)).toEqual([8, 7]);
  const released = { ...original, base: { ref: "release" } };
  expect((await read({ "pulls/7": released })).map((pr) => pr.number)).toEqual([8]);
});
