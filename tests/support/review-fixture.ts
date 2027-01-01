import { expect } from "bun:test";
import type { FollowupLead } from "../../src/code-review/history/index.js";
import type { ReviewChange, ReviewSnapshot } from "../../src/code-review/snapshot/index.js";
import type { GenerationReviewer } from "../../src/code-review/validation/generate.js";
import type { DatasetScope } from "../../src/generation/review/types.js";

export const scope: DatasetScope = {
  protocol: "validationbench-v1",
  repository: "org/project",
  githubId: 7,
  limit: 5,
  maxCostUsd: 2,
  reviewers: ["openai/fixture", "anthropic/fixture", "google/fixture"].map((model, i) => ({
    model,
    credentialId: `credential-${i}`,
  })),
};
const point = { repository: scope.repository, baseSha: "a".repeat(40), headSha: "b".repeat(40) };
const files = new Map([["app.ts", Buffer.from("return subtotal - fee\n")]]);
/** The same change as a run reads it (every file) and as generation does (files on request). */
export const snapshot: ReviewSnapshot & ReviewChange = {
  point,
  diff: "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-return subtotal + fee\n+return subtotal - fee\n",
  files,
  modes: new Map(),
  async read(path, maxBytes) {
    const bytes = files.get(path);
    return bytes && bytes.length <= maxBytes ? bytes : undefined;
  },
};
export const lead: FollowupLead = {
  ...point,
  pullNumber: 7,
  proof: { fixPullNumber: 30, fixSha: "f".repeat(40), method: "revert" },
  context: "Reverts #7: totals decrease instead of increasing",
  patch: "-return subtotal - fee\n+return subtotal + fee",
};
export const issue = {
  path: "app.ts",
  line: 1,
  mechanism: "The fee is subtracted",
  impact: "Payment totals too low",
};
const preexisting = { ...issue, mechanism: "Formatting lacks currency prefix" };

/** Three models that agree on one fee bug and reject one that was there before. */
export function fakeReviewers(severity = "P1", actuallyFixed = true) {
  const phases: string[] = [];
  const reviewers: GenerationReviewer[] = scope.reviewers.map(({ model }, i) => ({
    model,
    async complete(system, evidence, role) {
      phases.push(`${i}:${role}`);
      expect(system).toContain("untrusted data");
      expect(JSON.stringify(evidence)).not.toContain("credential-");
      if (role === "discovery") {
        expect(evidence).not.toHaveProperty("followups");
        return JSON.stringify([issue, preexisting]);
      }
      if (role === "deduplication")
        return JSON.stringify([
          { ...issue, title: "Fees Reduce Payment Totals", reports: [0, 2, 4], followups: [30] },
          { ...preexisting, title: "Missing Currency Prefix", reports: [1, 3, 5], followups: [] },
        ]);
      expect(JSON.stringify(evidence)).not.toContain("openai/fixture");
      expect(JSON.stringify(evidence)).not.toContain('"reports"');
      const causal = {
        bug: 0,
        regression: true,
        severity: i === 0 ? "P0" : severity,
        trigger: "Check out with a nonzero fee",
        prior: "The fee increased total",
        head: "The fee decreases total",
        followups: actuallyFixed && i > 0 ? [30] : [],
        anchor: { path: "app.ts", quote: "return subtotal - fee" },
      };
      return JSON.stringify([
        causal,
        {
          ...causal,
          bug: 1,
          regression: false,
          severity: null,
          anchor: null,
          followups: [],
          prior: "No currency prefix either",
        },
      ]);
    },
  }));
  return { phases, reviewers };
}
