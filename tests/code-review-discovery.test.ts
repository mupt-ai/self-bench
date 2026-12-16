import { expect, test } from "bun:test";
import { GitHub } from "../src/code-review/history/github.js";
import { addCandidate, type ReviewCase } from "../src/code-review/history/index.js";

test("one snapshot can carry distinct incident and review evidence", () => {
  const cases = new Map<string, ReviewCase>();
  const seed = { baseSha: "a", headSha: "b", pullNumber: 1, confidence: "high" as const };
  const bug = { path: "a.ts", line: 1, mechanism: "a", impact: "b", evidence: "c" };
  addCandidate(cases, "org/repo", {
    ...seed,
    source: "incident",
    bug,
    proof: { fixPullNumber: 2, fixSha: "c", method: "explicit" },
  });
  addCandidate(cases, "org/repo", {
    ...seed,
    source: "comment",
    bug: { ...bug, line: 2 },
    proof: { fixPullNumber: 1, fixSha: "d", method: "replacement", commentId: 3 },
  });
  expect(cases.size).toBe(1);
  const [row] = cases.values();
  expect(row?.source).toBe("mixed");
  expect(row?.bugs).toHaveLength(2);
  expect(row?.provenance.map((p) => p.fixPullNumber)).toEqual([2, 1]);
});

test("a full tenth page is complete only if there is no eleventh page of data", async () => {
  for (const more of [false, true]) {
    const api = new GitHub({
      repository: "org/repo",
      fetchImpl: (async (url: string) =>
        Response.json(
          url.endsWith("page=11") ? (more ? [1] : []) : Array(100).fill(1),
        )) as typeof fetch,
    });
    if (more) await expect(api.all("comments")).rejects.toThrow("pagination limit");
    else expect(await api.all("comments")).toHaveLength(1000);
  }
});
