import { expect, test } from "bun:test";
import { traceRegression } from "../src/code-review/history/regression.js";
import { type Phase, type Report, verified } from "../src/generation/regressions/replay.js";

const origin = "b".repeat(40);
const path = "src/pay.py";
const edited = { filename: path, status: "modified", additions: 1, deletions: 1 };
const reviewed = { ...edited, patch: "@@ -3 +3 @@\n-return subtotal\n+return subtotal - fee" };
const fixed = { ...edited, patch: "@@ -15 +15 @@\n-return subtotal - fee\n+return subtotal + fee" };
const testFile = {
  filename: "tests/test_pay.py",
  status: "added",
  additions: 2,
  deletions: 0,
  patch: "@@ -0,0 +1,2 @@\n+def test_fee():\n+    assert pay(100, 1) == 101",
};
const intro = {
  number: 7,
  commits: 1,
  merged_at: "2025-01-01",
  merge_commit_sha: "landed",
  user: { type: "User" },
  title: "Add fees",
  base: { ref: "main" },
  head: { sha: "reviewed" },
};
const fix = {
  ...intro,
  number: 30,
  merged_at: "2025-03-01",
  merge_commit_sha: "fixed",
  title: "Fix incorrect totals",
  head: { sha: "branch" },
};
const delta = (sha: string, ...files: unknown[]) => ({
  files,
  status: "ahead",
  merge_base_commit: { sha },
});
function trace(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    "pulls/30": fix,
    "pulls/7": intro,
    "commits/fixed": { parents: [{ sha: "parent" }] },
    "commits/landed": { parents: [{ sha: "trunk" }] },
    "compare/parent...fixed": delta("parent", fixed, testFile),
    "compare/trunk...landed": delta("trunk", reviewed),
    "compare/trunk...reviewed": delta("fork", reviewed),
    "compare/landed...parent": delta("landed"),
    [`commits/${origin}/pulls`]: [intro],
    "contents/tests/test_pay.py": {
      type: "file",
      encoding: "base64",
      size: 16,
      content: "YWJjZA==",
    },
    graphql: {
      data: {
        repository: {
          object: {
            blame: {
              ranges: [
                { startingLine: 1, endingLine: 14, commit: { oid: "a".repeat(40) } },
                { startingLine: 15, endingLine: 15, commit: { oid: origin } },
              ],
            },
          },
        },
      },
    },
    ...overrides,
  };
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const key = url.pathname.replace(/^\/(repos\/org\/project\/)?/, "");
    if (key === "graphql") {
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body)).variables).toEqual({
        owner: "org",
        name: "project",
        sha: "parent",
        path,
      });
    }
    if (!routes[key]) throw new Error(`Unexpected call ${key}`);
    return Response.json(routes[key]);
  }) as typeof fetch;
  return traceRegression({ repository: "org/project", token: "fixture", fetchImpl }, 30);
}

test("SZZ blames the removed line at the fix parent and anchors to the reviewed diff", async () => {
  const plan = await trace();
  expect(plan).toMatchObject({
    blamedSha: origin,
    parentSha: "parent",
    candidate: {
      baseSha: "fork",
      headSha: "reviewed",
      pullNumber: 7,
      bug: { line: 3, path },
      proof: { fixPullNumber: 30, method: "szz-pytest" },
    },
  });
  expect(plan.tests[0]?.lines).toEqual([1, 2]);
});

test("line blame rejects noncausal or incomplete evidence before running tests", async () => {
  await expect(trace({ "pulls/30": { ...fix, title: "Fix security issue" } })).rejects.toThrow(
    "Out of scope",
  );
  await expect(trace({ "compare/parent...fixed": delta("parent", fixed) })).rejects.toThrow(
    "pytest",
  );
  await expect(trace({ [`commits/${origin}/pulls`]: [intro, fix] })).rejects.toThrow("Ambiguous");
  await expect(trace({ "compare/trunk...reviewed": delta("fork", fixed) })).rejects.toThrow(
    "unique",
  );
  await expect(trace({ "compare/landed...parent": delta("unrelated") })).rejects.toThrow(
    "Nonlinear",
  );
});

test("four-way replay matches individual test IDs, never aggregate exit codes", async () => {
  const plan = await trace();
  const pass: Report = { a: "passed", b: "passed" };
  const fail: Report = { a: "failed", b: "failed" };
  const reports: Record<Phase, Report> = { base: pass, review: fail, parent: fail, fixed: pass };
  const candidate = verified(plan, reports, "image");
  expect(candidate.proof.regression?.tests).toEqual(["a", "b"]);
  expect(JSON.stringify(candidate)).not.toContain("YWJjZA==");
  for (const patch of [
    { base: fail },
    { fixed: fail },
    { review: pass },
    { parent: pass },
    { parent: {} },
    { review: { a: "failed" }, parent: { b: "failed" } },
  ] as Partial<typeof reports>[]) {
    expect(() => verified(plan, { ...reports, ...patch }, "image")).toThrow("No shared");
  }
});

test("only a scoped, unexpired worker callback can even look up a review job", async () => {
  const { reviewSource } = await import("../src/api/routes/review-source.js");
  const { signToken } = await import("../src/lib/signed-token.js");
  const key = {
    id: crypto.randomUUID(),
    orgId: 1,
    userId: 2,
    repoId: 3,
    expires: Date.now() + 10000,
  };
  for (const token of [
    signToken(key, "secret", "docs-source"),
    signToken({ ...key, expires: 0 }, "secret", "review-source"),
    signToken(key, "wrong", "review-source"),
  ]) {
    let status = 0;
    await reviewSource(
      `Bearer ${token}`,
      "secret",
      {
        writeHead: (n: number) => {
          status = n;
        },
        end() {},
      } as unknown as Parameters<typeof reviewSource>[2],
      {} as Parameters<typeof reviewSource>[3],
    );
    expect(status).toBe(403);
  }
});

test("a multi-commit landing must include the whole PR before blaming the fix", async () => {
  const multi = { ...fix, commits: 2 };
  const extra = { ...fixed, filename: "src/other.py" };
  await expect(
    trace({ "pulls/30": multi, "pulls/30/files": [extra, fixed, testFile] }),
  ).rejects.toThrow("complete PR");
  await expect(
    trace({ "pulls/30": multi, "pulls/30/files": [{ ...fixed, patch: "other" }, testFile] }),
  ).rejects.toThrow("complete PR");
  const shifted = {
    ...fixed,
    patch: fixed.patch.replace("@@ -15 +15 @@", "@@ -6,2 +6,2 @@\n old context"),
  };
  const other = { ...fixed, patch: fixed.patch.replace("+ fee", "+ tax") };
  await expect(trace({ "pulls/30": multi, "pulls/30/files": [other, testFile] })).rejects.toThrow(
    "complete PR",
  );
  const plan = await trace({ "pulls/30": multi, "pulls/30/files": [testFile, shifted] });
  expect(plan.candidate.pullNumber).toBe(7);
});

test("the vault lifetime exceeds the full serial replay budget and workflow deadline", async () => {
  const { regressionClient } = await import("../src/generation/regressions/client.js");
  type Deps = Parameters<typeof regressionClient>;
  let expires = 0,
    timeout = 0;
  const vault = {
    memberRecords: async (_: unknown, use: (store: unknown) => Promise<void>) =>
      use({
        write: async (_: string, job: { expires: number }) => {
          expires = job.expires;
        },
      }),
  } as unknown as Deps[2];
  const client = {
    workflow: {
      start: async (_: unknown, options: { workflowExecutionTimeout: number }) => {
        timeout = options.workflowExecutionTimeout;
      },
    },
  } as unknown as Deps[0];
  const api = regressionClient(client, "test", vault);
  await api.start(
    { orgId: 1, userId: 2, repoId: 3 },
    { repository: "org/project", githubId: 1, userGithubId: 2 },
  );
  expect(timeout).toBeGreaterThan(20 * (2 * 5 + 24) * 60_000);
  expect(expires).toBeGreaterThan(Date.now() + timeout);
});
