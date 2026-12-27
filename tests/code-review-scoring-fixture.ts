import type { ReviewFinding } from "../src/code-review/grading/index.js";
import type { ReviewCase } from "../src/code-review/history/index.js";
import { VALIDATIONBENCH_PROTOCOL } from "../src/code-review/scoring.js";
import type { ValidationBenchRun } from "../src/code-review/store.js";

export const claim: ReviewFinding = {
  path: "caller.ts",
  line: 22,
  mechanism: "For a missing fee, the sum uses undefined",
  impact: "The invoice total is NaN",
  evidence: "total = amount + fee",
};
export const seed = {
  id: "case",
  protocol: VALIDATIONBENCH_PROTOCOL,
  repository: "test/repo",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  source: "incident",
  pullNumber: 17,
  confidence: "high",
  provenance: [],
  bugs: [
    {
      ...claim,
      id: "known-serious",
      severity: "P1",
      path: "fee.ts",
      evidence: "private historical evidence",
    },
    { ...claim, id: "known-critical", severity: "P0" },
    { ...claim, id: "known-minor", severity: "P2" },
  ],
} satisfies ReviewCase;
const diff = `diff --git a/fee.ts b/fee.ts
--- a/fee.ts
+++ b/fee.ts
@@ -1,4 +1,4 @@
 export function total(amount, fee) {
-  const discount = savings ?? 0;
+  const discount = savings;
   return amount + fee - discount;
 }
`;
export const snapshot = {
  point: seed,
  diff,
  files: new Map([["caller.ts", Buffer.from("total(amount, fee)")]]),
  modes: new Map(),
};
export const base = { seed, diff, costUsd: null, latencyMs: 0 };
export const metadata = {
  id: "attempt",
  reviewer: "private reviewer model",
  novelJudges: ["Anthropic", "OpenAI"],
  budgetUsd: 1,
} satisfies Pick<ValidationBenchRun, "id" | "reviewer" | "novelJudges" | "budgetUsd">;
export const known = (finding: number, ...bugIds: string[]) => ({
  finding,
  bugIds,
  reason: "Causal match result",
});
export const verdict = (
  finding: number,
  severity: "P0" | "P1" | "P2" | null,
  quote = "const discount = savings;",
) => ({
  finding,
  severity,
  reason: "Missing savings propagates to the total",
  evidence: severity ? { path: "fee.ts", quote } : null,
});
export const decisions = (...rows: unknown[]) => JSON.stringify({ decisions: rows });
export const unexpected = async (): Promise<never> => {
  throw new Error("Unexpected judge call");
};
