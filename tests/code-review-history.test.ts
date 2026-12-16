import { expect, test } from "bun:test";
import { generateReviewCases, type HistoryOptions } from "../src/code-review/history/index.js";

const repository = "company/project";
const author = { login: "owner", type: "User" };
const date = (hour: number) => `2025-01-01T0${hour}:00:00Z`;
const path = "src/items.ts";
const old = "return item.value";
const corrected = "return item?.value";
const patch = (body: string) => ({
  filename: path,
  status: "modified",
  patch: `@@ -4 +4 @@\n${body}`,
  additions: 1,
  deletions: 1,
});
const fix = patch(`-${old}\n+${corrected}`);
const intro = patch(`-return item\n+${old}`);
const compare = (base: string, ...files: unknown[]) => ({
  status: "ahead",
  merge_base_commit: { sha: base },
  files,
});
const commit = (sha: string, hour: number, ...parents: string[]) => ({
  sha,
  parents: parents.map((sha) => ({ sha })),
  commit: { committer: { date: date(hour) } },
});
const pr = {
  number: 1,
  title: "Read item value",
  body: "",
  user: author,
  commits: 2,
  merged_at: date(6),
  merge_commit_sha: "merged",
  head: { sha: "final" },
  base: { sha: "base", ref: "main" },
  review_comments: 1,
};
const note = {
  id: 11,
  pull_request_review_id: 9,
  user: { login: "reviewer", type: "User" },
  body: `This crashes when item is missing. Use optional chaining.\n\n\`\`\`suggestion\n${corrected}\n\`\`\``,
  path,
  side: "RIGHT",
  original_line: 4,
  original_commit_id: "reviewed",
  line: null,
  commit_id: "final",
  diff_hunk: intro.patch,
  created_at: date(2),
  updated_at: date(2),
};
const review = { id: 9, commit_id: "reviewed", state: "COMMENTED", submitted_at: date(3) };
const bugfix = {
  ...pr,
  review_comments: 0,
  number: 2,
  title: "Fix crash when item is missing",
  body: "Regression introduced by #1",
  merged_at: date(8),
  merge_commit_sha: "fixed",
  head: { sha: "branch" },
};
function fixture(): Record<string, unknown> {
  return {
    "pulls/1": pr,
    "pulls/2": bugfix,
    "commits/fixed": commit("fixed", 8, "merged", "branch"),
    "commits/merged": commit("merged", 6, "base", "final"),
    "compare/merged...fixed": compare("merged", fix, { filename: "testing/test.ts" }),
    "compare/base...merged": compare("base", intro),
    "compare/base...final": compare("fork", intro),
    commits: [{ sha: "merged" }],
    "commits/merged/pulls": [pr],
    "pulls/1/comments": [note],
    "pulls/1/reviews": [review],
    "pulls/1/commits": [commit("reviewed", 1, "fork"), commit("final", 4, "reviewed")],
    "compare/base...reviewed": compare("fork", intro),
    "compare/reviewed...final": compare("reviewed", fix),
  };
}
function run(
  routes: Record<string, unknown>,
  options: Partial<HistoryOptions> = {},
  discover = false,
) {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://enterprise.example");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token");
    const key = url.pathname.replace(/^\/api\/v3\/(repos\/company\/project\/)?/, "");
    const route = routes[`${key}:${url.searchParams.get("page")}`] ?? routes[key];
    if (!route) throw new Error(`Unexpected API call: ${url}`);
    return Response.json(route);
  }) as typeof fetch;
  return generateReviewCases({
    repository,
    token: "test-token",
    githubApiUrl: "https://enterprise.example/api/v3/",
    fetchImpl,
    source: "comment",
    ...(discover ? {} : { pullNumbers: [1] }),
    ...options,
  });
}
test("stale display anchor: reconstruct exact reviewed head and merge base, not merged branch", async () => {
  const routes = fixture();
  routes["pulls/1/comments:1"] = Array(100).fill({ ...note, in_reply_to_id: 5 });
  routes["pulls/1/comments:2"] = [note, note];
  const result = await run(routes, { pullNumbers: [1, 1] });
  expect(result.cases).toHaveLength(1);
  const row = result.cases[0];
  expect(row).toMatchObject({
    source: "comment",
    confidence: "high",
    headSha: "reviewed",
    baseSha: "fork",
  });
  expect(row?.bugs).toHaveLength(1);
  expect(row?.bugs[0]).toMatchObject({ path, line: 4 });
  expect(row?.bugs[0]?.impact).toContain("crashes");
  expect(row?.bugs[0]?.mechanism).toContain(corrected);
  expect(row?.provenance[0]).toMatchObject({ fixSha: "final", commentId: 11, reviewId: 9 });
});
for (const [name, override] of Object.entries({
  acknowledgment: { body: "Thanks! This fixes the issue that caused the crash." },
  author: { user: author },
  reply: { in_reply_to_id: 2 },
  bot: { user: { login: "bot", type: "Bot" } },
  edited: { updated_at: date(5) },
  wrongSide: { side: "LEFT" },
  stale: { original_commit_id: "old" },
  moved: { original_line: 5 },
  wrongHunk: { diff_hunk: "+other()" },
  unimplemented: { body: note.body.replace(corrected, "return newItem") },
}))
  test(`reject ${name} feedback`, async () => {
    const routes = fixture();
    routes["pulls/1/comments"] = [{ ...note, ...override }];
    expect((await run(routes)).cases).toEqual([]);
  });
for (const [name, override] of Object.entries({
  late: { "pulls/1/reviews": [{ ...review, submitted_at: date(5) }] },
  nonlinear: {
    "pulls/1/commits": [commit("reviewed", 1, "fork"), commit("final", 4, "reviewed", "other")],
  },
  unrelated: { "compare/reviewed...final": compare("reviewed", patch("-different()\n+other()")) },
  truncated: { "compare/reviewed...final": compare("reviewed", { ...fix, deletions: 2 }) },
  reverted: {
    "pulls/1": { ...pr, commits: 3 },
    "pulls/1/commits": [
      commit("reviewed", 1, "fork"),
      commit("changed", 4, "reviewed"),
      commit("final", 5, "changed"),
    ],
    "compare/reviewed...changed": compare("reviewed", fix),
    "compare/reviewed...final": compare("reviewed"),
  },
}))
  test(`reject ${name} changes`, async () => {
    expect((await run({ ...fixture(), ...override })).cases).toEqual([]);
  });
const incident = { source: "incident", pullNumbers: [2] } as const;
test("explicit regression has to match landed and actual reviewed addition", async () => {
  const routes = fixture();
  const result = await run(routes, { ...incident, pullNumbers: [2] });
  expect(result.cases[0]).toMatchObject({
    source: "incident",
    pullNumber: 1,
    headSha: "final",
    baseSha: "fork",
    confidence: "high",
  });
  expect(result.cases[0]?.provenance[0]?.fixPullNumber).toBe(2);
  expect(result.cases[0]?.bugs[0]?.impact).toContain("Fix crash");
});
test("file lineage fallback requires one associated PR", async () => {
  const routes = fixture();
  routes["pulls/2"] = { ...bugfix, body: null };
  const opts = { source: "incident" as const, pullNumbers: [2] };
  expect((await run(routes, opts)).cases[0]?.confidence).toBe("medium");
  routes["commits/merged/pulls"] = [pr, pr];
  expect((await run(routes, opts)).cases).toEqual([]);
});
for (const [name, override] of Object.entries({
  conflict: { "pulls/2": { ...bugfix, body: "Regression from #1 or #3" } },
  foreign: { "pulls/2": { ...bugfix, body: "Regression from other/repo#1" } },
  date: { "pulls/2": { ...bugfix, merged_at: date(1) } },
  landed: { "compare/base...merged": compare("base", fix) },
  reviewed: { "compare/base...final": compare("base", fix) },
  ambiguous: { "compare/merged...fixed": compare("merged", fix, { ...fix, filename: "other.ts" }) },
}))
  test(`reject invalid incident ${name}`, async () => {
    expect(
      (await run({ ...fixture(), ...override }, { source: "incident", pullNumbers: [2] })).cases,
    ).toEqual([]);
  });
test("rank explicit regression links and paginate repository comments automatically", async () => {
  const routes = fixture();
  routes["search/issues:1"] = { items: [bugfix], total_count: 1, incomplete_results: false };
  routes["pulls/comments:1"] = Array(100).fill({ ...note, body: "thanks" });
  routes["pulls/comments:2"] = [
    {
      ...note,
      pull_request_url: "https://enterprise.example/api/v3/repos/company/project/pulls/1",
    },
  ];
  const result = await run(routes, { source: "both", pullNumbers: [], scanLimit: 2 });
  expect(result.cases).toEqual([]);
  const found = await run(routes, { source: "both", scanLimit: 2 }, true);
  expect(found.cases.map((row) => row.source)).toEqual(["incident", "comment"]);
});
test("reject disconnected line with identical content and a changed offset", async () => {
  const routes = fixture();
  routes.commits = [{ sha: "newer" }];
  routes["pulls/2"] = { ...bugfix, merge_commit_sha: "another" };
  routes["commits/another"] = commit("another", 8, "newer", "branch");
  routes["compare/newer...another"] = compare("newer", fix);
  routes["compare/merged...newer"] = compare("merged", {
    ...fix,
    patch: "@@ -1 +1,2 @@\n unchanged\n+inserted",
    deletions: 0,
  });
  expect((await run(routes, { source: "incident", pullNumbers: [2] })).cases).toEqual([]);
});
test("skip templated description and prevent attributing a list expansion to the last contributor", async () => {
  const routes = fixture();
  routes["pulls/2"] = { ...bugfix, body: "<!-- introduced by #3 -->\nRegression introduced by #1" };
  const options = { source: "incident" as const, pullNumbers: [2] };
  expect((await run(routes, options)).cases[0]?.bugs[0]?.impact).not.toContain("#3");
  routes["pulls/2"] = { ...bugfix, body: null };
  const list = "const flags = `one,two,three,four`";
  routes["compare/merged...fixed"] = compare(
    "merged",
    patch(`-${list}\n+const flags = \`one,two,new,three,four\``),
  );
  expect((await run(routes, options)).rejected[0]?.reason).toContain("Additive list");
});
test("wrapping a multi-argument call in a guard is not just adding a list entry", async () => {
  const routes = fixture();
  routes["pulls/2"] = { ...bugfix, body: null };
  const call = 'return lookup(item, "value", fallback)';
  const callIntro = patch(`-return item\n+${call}`);
  routes["compare/base...merged"] = compare("base", callIntro);
  routes["compare/base...final"] = compare("fork", callIntro);
  routes["compare/merged...fixed"] = compare("merged", patch(`-${call}\n+if (item) ${call}`));
  expect((await run(routes, { source: "incident", pullNumbers: [2] })).cases).toHaveLength(1);
});
test("a reindented or moved line is not a new defect, even in a substantive patch", async () => {
  const routes = fixture();
  const moved = {
    ...patch(`-   ${old}\n-previous()\n+${old}\n+different()`),
    additions: 2,
    deletions: 2,
  };
  routes["compare/base...merged"] = compare("base", moved);
  routes["compare/base...reviewed"] = compare("fork", moved);
  expect((await run(routes, { source: "incident", pullNumbers: [2] })).cases).toEqual([]);
  expect((await run(routes)).cases).toEqual([]);
});
test("exclude prototype pollution from discovery and explicit nominations", async () => {
  const blocked = { ...bugfix, title: "Fix Prototype Pollution" };
  const routes = {
    "search/issues:1": { items: [blocked], total_count: 1, incomplete_results: false },
  };
  expect((await run(routes, { source: "incident" }, true)).cases).toEqual([]);
  const nominated = await run(
    { "pulls/2": { ...bugfix, body: "prototype-pollution" } },
    { source: "both", pullNumbers: [2] },
  );
  expect(nominated.rejected).toEqual([{ pullNumber: 2, reason: "Out of scope" }]);
});

test("limit caps returned snapshots rather than stopping evidence discovery", async () => {
  const routes = fixture();
  routes["pulls/3"] = { ...pr, number: 3, merged_at: null };
  const result = await run(routes, { source: "both", pullNumbers: [2, 3], limit: 1 });
  expect(result.cases).toHaveLength(1);
  expect(result.rejected.some((r) => r.pullNumber === 2 && r.reason.startsWith("comment:"))).toBe(
    true,
  );
  expect(result.rejected.some((r) => r.pullNumber === 3)).toBe(true);
});
