import { expect, test } from "bun:test";
import { reviewAttempt } from "../src/code-review/attempt.js";
import {
  gradeValidationBench,
  validateValidationBenchRubric,
} from "../src/code-review/grading/validationbench.js";
import type { ReviewCase } from "../src/code-review/history/index.js";
import {
  aggregateValidationBench,
  validationBenchJudgeFamily,
  validationBenchMetrics,
} from "../src/code-review/scoring.js";

import {
  base,
  claim,
  decisions,
  known,
  metadata,
  seed,
  snapshot,
  unexpected,
  verdict,
} from "./code-review-scoring-fixture.js";

test("duplicate known comments count individually for precision, but serious bug IDs count once per attempt", async () => {
  const score = await gradeValidationBench({
    ...base,
    findings: [claim, claim, claim],
    matchKnown: async (prompt) => {
      expect(prompt).toContain("equivalent wording or locations in different files");
      expect(prompt).toContain("private historical evidence");
      return decisions(
        known(1, "known-serious"),
        known(0, "known-serious"),
        known(2, "known-minor"),
      );
    },
    novelJudges: [unexpected, unexpected],
  });
  expect(score).toMatchObject({
    seriousFound: 1,
    seriousTotal: 2,
    creditedComments: 3,
    totalComments: 3,
  });
  expect(score.recall).toBe(0.5);
  expect(score.precision).toBe(1);
  expect(score.f1).toBeCloseTo(2 / 3);
  expect(score.decisions.map((row) => row.bugIds)).toEqual([
    ["known-serious"],
    ["known-serious"],
    ["known-minor"],
  ]);
});

test("unmatched comments require two blind, independent judges, both with verifiable changed code", async () => {
  const prompts: string[] = [];
  const score = await gradeValidationBench({
    ...base,
    findings: [claim, claim, claim, claim],
    matchKnown: async () => decisions(known(0, "known-critical"), known(1), known(2), known(3)),
    novelJudges: [
      async (prompt) => {
        prompts.push(prompt);
        return decisions(verdict(1, "P2"), verdict(2, "P1"), verdict(3, "P1"));
      },
      async (prompt) => {
        prompts.push(prompt);
        return decisions(
          verdict(1, "P1"),
          verdict(2, null),
          verdict(3, "P1", "return amount + fee - discount;"),
        );
      },
    ],
  });
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toBe(prompts[1]);
  expect(prompts[0]).not.toContain("known-critical");
  expect(prompts[0]).not.toContain("private historical evidence");
  expect(prompts[0]?.split("\n").at(-1)).not.toContain('"finding":0');
  expect(score).toMatchObject({ recall: 0.5, precision: 0.5, f1: 0.5 });
  expect(score.decisions.map((d) => d.verdict)).toEqual([
    "known",
    "novel",
    "uncredited",
    "uncredited",
  ]);
  expect(score.decisions[1]?.novelJudges?.map((d) => d.severity)).toEqual(["P2", "P1"]);
  expect(score.decisions[3]?.novelJudges?.[1].reason).toContain("verifiable changed line");
});

test("removed guards count as changed code; evidence cannot be moved to another file", async () => {
  const deleted = `diff --git a/guard.ts b/guard.ts
--- a/guard.ts
+++ /dev/null
@@ -1 +0,0 @@
-if (!fee) return 0;
`;
  const row = (path: string) =>
    decisions({ ...verdict(0, "P1"), evidence: { path, quote: "if (!fee) return 0;" } });
  const trial = {
    ...base,
    diff: deleted,
    findings: [claim],
    matchKnown: async () => decisions(known(0)),
  };
  expect(
    (
      await gradeValidationBench({
        ...trial,
        novelJudges: [async () => row("guard.ts"), async () => row("guard.ts")],
      })
    ).precision,
  ).toBe(1);
  expect(
    (
      await gradeValidationBench({
        ...trial,
        novelJudges: [async () => row("guard.ts"), async () => row("wrong.ts")],
      })
    ).precision,
  ).toBe(0);
});

test("matching can find both serious bugs in one comment, but each comment earns one precision credit", async () => {
  const score = await gradeValidationBench({
    ...base,
    findings: [claim],
    matchKnown: async () => decisions(known(0, "known-serious", "known-critical")),
    novelJudges: [unexpected, unexpected],
  });
  expect(score).toMatchObject({
    seriousFound: 2,
    seriousTotal: 2,
    creditedComments: 1,
    recall: 1,
    precision: 1,
    f1: 1,
  });
});

test("valid empty submissions are scored without judge calls and undefined ratios stay null", async () => {
  const score = await gradeValidationBench({
    ...base,
    findings: [],
    matchKnown: unexpected,
    novelJudges: [unexpected, unexpected],
  });
  expect(score).toMatchObject({
    seriousFound: 0,
    seriousTotal: 2,
    totalComments: 0,
    creditedComments: 0,
    recall: 0,
    precision: null,
    f1: null,
  });
  expect(
    validationBenchMetrics({
      seriousFound: 0,
      seriousTotal: 0,
      totalComments: 3,
      creditedComments: 1,
    }),
  ).toEqual({ recall: null, precision: 1 / 3, f1: null });
  expect(
    validationBenchMetrics({
      seriousFound: 0,
      seriousTotal: 2,
      totalComments: 3,
      creditedComments: 0,
    }),
  ).toEqual({ recall: 0, precision: 0, f1: 0 });
  expect(aggregateValidationBench([])).toMatchObject({
    attempts: 0,
    recall: null,
    precision: null,
    f1: null,
  });
});

test("legacy, ambiguous and no-serious-bug rubrics fail closed before review", async () => {
  const first = seed.bugs[0];
  const minor = seed.bugs[2];
  if (!first || !minor) throw new Error("Missing fixture");
  for (const key of [
    { bugs: seed.bugs },
    { ...seed, bugs: [] },
    { ...seed, bugs: [minor] },
    { ...seed, bugs: [first, first] },
    { ...seed, bugs: [{ ...first, severity: undefined }] },
  ]) {
    expect(() => validateValidationBenchRubric(key as ReviewCase)).toThrow(
      "Invalid ValidationBench",
    );
  }
  await expect(
    reviewAttempt(metadata, { ...seed, bugs: [] }, snapshot, unexpected, [unexpected, unexpected]),
  ).rejects.toThrow("Invalid ValidationBench");
});

test("missing, duplicate, or fabricated judge matches are grading failures, not zero scores", async () => {
  for (const bad of [
    decisions(),
    decisions(known(0), known(0)),
    decisions(known(0, "fabricated"), known(1)),
    decisions(known(0, "known-critical", "known-critical"), known(1)),
  ]) {
    await expect(
      gradeValidationBench({
        ...base,
        findings: [claim, claim],
        matchKnown: async () => bad,
        novelJudges: [unexpected, unexpected],
      }),
    ).rejects.toThrow();
  }
  await expect(
    gradeValidationBench({
      ...base,
      findings: [claim],
      matchKnown: async () => decisions(known(0)),
      novelJudges: [async () => decisions({ ...verdict(0, "P0"), evidence: null }), unexpected],
    }),
  ).rejects.toThrow("Incomplete novel judge evidence");
});

test("judge family belongs to the catalog model, not the gateway", () => {
  for (const id of ["claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"])
    expect(validationBenchJudgeFamily(id)).toBe("anthropic");
  for (const id of ["gpt-6.2-sol", "openai/gpt-6.2-sol"])
    expect(validationBenchJudgeFamily(id)).toBe("openai");
  for (const id of ["custom/gpt-6.2-sol", "dari/routing", "openrouter/auto"])
    expect(validationBenchJudgeFamily(id)).toBeUndefined();
});
