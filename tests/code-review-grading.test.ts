import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  gradeReview,
  gradingSource,
  parseReview,
  REVIEW_PROMPT,
  type ReviewBug,
  type ReviewDecision,
  type ReviewFinding,
  type ReviewScore,
} from "../src/code-review/grading/index.js";

const diff = `diff --git a/list.ts b/list.ts
--- a/list.ts
+++ b/list.ts
@@ -10,3 +10,3 @@
-const size = input.size ?? 50;
+const size = input.size || 50;
-const page = users.slice(start, start + size);
+const page = users.reverse().slice(start, start + size);
-return page;
+return page.slice(1);`;
const bugs: ReviewBug[] = [
  {
    id: "review",
    path: "list.ts",
    line: 10,
    mechanism: "Logical OR replaces an explicit zero limit",
    impact: "Empty page request returns entries",
    evidence: "Reviewer reproduced with size=0; author reverted to nullish fallback",
  },
  {
    id: "incident",
    path: "list.ts",
    line: 11,
    mechanism: "In-place reversal mutates the caller's array",
    impact: "Repeated calls alternate order",
    evidence: "Incident traced to reversal, resolved by copying before reverse",
  },
];
const zero: ReviewFinding = {
  path: "list.ts",
  line: 10,
  mechanism: "0 is falsy so the default kicks in",
  impact: "Asking for no users gives a nonempty list",
  evidence: "input.size || 50 evaluates to 50 for 0",
};
const mutation: ReviewFinding = {
  ...zero,
  line: 11,
  mechanism: "reverse writes back to users",
  impact: "Second fetch flips results back",
  evidence: "users.reverse() aliases the input",
};
const trial = { bugs, diff, costUsd: 0.02, latencyMs: 92 };
const raw = (...findings: ReviewFinding[]) => JSON.stringify({ findings });
function answer(...decisions: unknown[]) {
  return async () => JSON.stringify({ decisions });
}
const hit: Omit<ReviewDecision, "quote"> = {
  finding: 0,
  verdict: "hit",
  bugId: "review",
  span: "0m",
  reason: "The new fallback treats zero as missing on the page size path.",
};

test("paraphrase earns strict credit, symptom-only and repeated reports do not", async () => {
  const symptom = {
    ...mutation,
    mechanism: "Unexpected order",
    evidence: "Page starts with the wrong user",
  };
  const repeat = { ...zero, mechanism: "Zero triggers the RHS" };
  const score = await gradeReview({
    ...trial,
    raw: raw(zero, symptom, repeat),
    judge: async (prompt) => {
      expect(REVIEW_PROMPT).not.toContain(bugs[0]?.evidence ?? "");
      expect(prompt).toContain("Never supply a missing causal step");
      expect(prompt).toContain("affected code path");
      expect(prompt).toContain("Incident traced");
      expect(prompt).toContain("users.reverse()");
      return answer({ ...hit, finding: 2, span: "2m" }, hit, {
        finding: 1,
        verdict: "near_miss",
        bugId: "incident",
        span: "1m",
        reason: "Does not identify the mutation",
      })();
    },
  });
  expect(score).toMatchObject({
    valid: true,
    matched: 1,
    total: 2,
    recall: 0.5,
    duplicates: 1,
    nearMisses: 1,
    confirmedFalsePositives: 0,
    costUsd: 0.02,
    latencyMs: 92,
  });
  expect(score.decisions.map((d) => d.verdict)).toEqual(["hit", "near_miss", "duplicate"]);
});

test("an identical finding cannot claim two different bug ids", async () => {
  const score = await gradeReview({
    ...trial,
    raw: raw(zero, zero),
    judge: answer(hit, { ...hit, finding: 1, span: "1m", bugId: "incident" }),
  });
  expect(score).toMatchObject({ matched: 1, duplicates: 1 });
});

test("multiple independent hits score identically with the standalone Node verifier", async () => {
  const decisions = [
    hit,
    {
      ...hit,
      finding: 1,
      bugId: "incident",
      span: "1e",
      reason: "Identifies mutation driving unstable ordering",
    },
  ];
  const input = { ...trial, raw: raw(zero, mutation) };
  const score = await gradeReview({ ...input, judge: answer(...decisions) });
  const standalone: ReviewScore = JSON.parse(
    execFileSync("node", ["--input-type=module"], {
      encoding: "utf8",
      input: `${gradingSource()}
const result = await gradeReview({...${JSON.stringify(input)}, judge:async()=>JSON.stringify(${JSON.stringify({ decisions })})});
console.log(JSON.stringify(result));`,
    }),
  );
  expect(standalone).toEqual(score);
  expect(score.protocol).toBe("review-spans-v2");
  expect(score.decisions.map((d) => d.quote)).toEqual([zero.mechanism, mutation.evidence]);
  expect(score.recall).toBe(1);
});

test("only diff-supported contradictions count as false positives, never new bugs or risk", async () => {
  const claims = [
    "The fallback is 10",
    "Drops the first item",
    "Might be expensive",
    "Drops last item",
    "Empty pages cause a crash",
  ];
  const findings = claims.map((mechanism) => ({ ...zero, mechanism }));
  const decision = (finding: number, verdict: string, code: string, reason: string) => ({
    finding,
    verdict,
    bugId: null,
    span: `${finding}m`,
    reason,
    code,
  });
  const score = await gradeReview({
    ...trial,
    raw: raw(...findings),
    judge: answer(
      decision(0, "false_positive", "input.size || 50", "Fallback is 50"),
      decision(1, "novel", "page.slice(1)", "Skips the zeroth index"),
      decision(2, "unjudged", "", "Speculative risk"),
      decision(3, "novel", "page.pop()", "Unsupported"),
      decision(4, "false_positive", "", "No evidence"),
    ),
  });
  expect(score).toMatchObject({ recall: 0, confirmedFalsePositives: 1, novel: 1, unjudged: 3 });
  expect(score.decisions[0]?.code).toBe("input.size || 50");
});

test("distinguish abstention from invalid submissions and retain trial costs without judging", async () => {
  const judge = async () => {
    throw new Error("unexpected judge call");
  };
  expect(await gradeReview({ ...trial, judge, raw: raw() })).toMatchObject({
    valid: true,
    recall: 0,
  });
  expect(parseReview(`\`\`\`json\n${raw(zero)}\n\`\`\``)).toEqual([zero]);
  for (const input of [
    "not json",
    "null",
    "[]",
    "{}",
    raw(...Array(21).fill(zero)),
    ...[
      { line: 0 },
      { line: 1.5 },
      { path: "/private" },
      { path: "../escape" },
      { evidence: " " },
      { impact: "a".repeat(1501) },
      { verdict: "hit" },
    ].map((fields) => raw(zero, { ...zero, ...fields })),
  ]) {
    expect(await gradeReview({ ...trial, judge, raw: input })).toMatchObject({
      valid: false,
      recall: 0,
      total: 2,
      costUsd: 0.02,
      latencyMs: 92,
    });
  }
});

test("bad rubrics and malformed or fabricated judge evidence fail separately from reviewer scores", async () => {
  const input = { ...trial, raw: raw(zero), judge: answer(hit) };
  for (const key of [[], [...bugs, ...bugs]])
    await expect(gradeReview({ ...input, bugs: key })).rejects.toThrow("rubric");
  for (const judge of [
    answer(),
    answer(hit, hit),
    answer({ ...hit, finding: 1 }),
    answer({ ...hit, verdict: "maybe" }),
    answer({ ...hit, quote: mutation.mechanism }),
    answer({ ...hit, span: undefined }),
    answer({ ...hit, span: "1m" }),
    answer({ ...hit, span: "__proto__" }),
    answer({ ...hit, span: "0n" }),
    answer({ ...hit, bugId: "unknown" }),
    async () => "invalid",
  ]) {
    await expect(gradeReview({ ...input, judge })).rejects.toThrow();
  }
});

test("judge context retains late changed lines in a large diff", async () => {
  const longDiff = `diff --git a/big b/big\n+${"x".repeat(50000)}\n${diff}`;
  await gradeReview({
    ...trial,
    diff: longDiff,
    raw: raw(zero),
    judge: async (prompt) => {
      expect(prompt).toContain("+const size = input.size || 50;");
      expect(prompt).not.toContain("xxxxxxxxxxx");
      return answer(hit)();
    },
  });
});

test("replay local judge calibration with all seven adjudicated findings", async () => {
  const fixture = await Bun.file(
    new URL("./fixtures/review-calibration.json", import.meta.url),
  ).json();
  const score = await gradeReview({
    ...trial,
    raw: raw(...fixture.findings),
    // Convert the archived v1 quotes to their containing v2 spans, without changing verdicts.
    judge: answer(
      ...fixture.decisions.map(({ quote, ...row }: ReviewDecision) => {
        const item = fixture.findings[row.finding];
        const field = [item.mechanism, item.impact, item.evidence].findIndex((value) =>
          value.includes(quote),
        );
        return { ...row, span: `${row.finding}${"mie"[field]}` };
      }),
    ),
  });
  expect(score.decisions.map((row) => row.verdict)).toEqual([
    "hit",
    "hit",
    "duplicate",
    "near_miss",
    "novel",
    "false_positive",
    "unjudged",
  ]);
});
