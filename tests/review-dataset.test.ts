import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { reviewAttempt } from "../src/code-review/attempt.js";
import type { FollowupLead } from "../src/code-review/history/followups.js";
import type { ReviewSnapshot } from "../src/code-review/snapshot/index.js";
import { reviewStore } from "../src/code-review/store.js";
import {
  type GenerationReviewer,
  generateValidationCase,
} from "../src/code-review/validation/generate.js";
import type { Vault } from "../src/db/vault.js";
import { reviewDatasetActivities } from "../src/generation/review/activities.js";
import { checkDecision } from "../src/generation/review/decision.js";
import { datasetJob } from "../src/generation/review/job.js";
import { scopeProblem } from "../src/generation/review/scope.js";
import type { DatasetScope } from "../src/generation/review/types.js";

const scope: DatasetScope = {
  protocol: "validationbench-v1",
  repository: "org/project",
  githubId: 7,
  scanLimit: 5,
  maxCostUsd: 2,
  reviewers: ["openai/fixture", "anthropic/fixture", "google/fixture"].map((model, i) => ({
    model,
    credentialId: `credential-${i}`,
  })),
};
const point = { repository: scope.repository, baseSha: "a".repeat(40), headSha: "b".repeat(40) };
const snapshot: ReviewSnapshot = {
  point,
  diff: "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-return subtotal + fee\n+return subtotal - fee\n",
  files: new Map([["app.ts", Buffer.from("return subtotal - fee\n")]]),
  modes: new Map(),
};
const lead: FollowupLead = {
  ...point,
  pullNumber: 7,
  proof: { fixPullNumber: 30, fixSha: "f".repeat(40), method: "revert" },
  context: "Reverts #7: totals decrease instead of increasing",
  patch: "-return subtotal - fee\n+return subtotal + fee",
};
const issue = {
  path: "app.ts",
  line: 1,
  mechanism: "The fee is subtracted",
  impact: "Payment totals too low",
};
const preexisting = { ...issue, mechanism: "Formatting lacks currency prefix" };

function fakeReviewers(severity = "P1", actuallyFixed = true) {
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
          { ...issue, reports: [0, 2, 4], followups: [30] },
          { ...preexisting, reports: [1, 3, 5], followups: [] },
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

test("one bounded scope requires three independent vendors and validates an optional spend cap", () => {
  const { maxCostUsd, ...uncapped } = scope;
  expect(scopeProblem(uncapped)).toBeUndefined();
  expect(scopeProblem({ ...uncapped, maxCostUsd: maxCostUsd ?? 2 })).toBeUndefined();
  expect(
    scopeProblem({
      ...scope,
      reviewers: scope.reviewers.map((reviewer, i) =>
        i === 1 ? { ...reviewer, model: "openai/another" } : reviewer,
      ),
    }),
  ).toMatch(/different/);
  expect(scopeProblem({ ...scope, scanLimit: 21 })).toMatch(/limit/);
  expect(scopeProblem({ ...scope, maxCostUsd: 0 })).toMatch(/cap/);
});

test("every exact version must be decided once", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  for (const reject of [[], ["a"], ["stale"], ["b", "b"]])
    expect(checkDecision(rows, { accept: ["a"], reject })).toBeDefined();
  expect(checkDecision(rows, { accept: ["a"], reject: ["b"] })).toBeUndefined();
});

test("blind enrichment, deduplication and independent causal votes produce a private serious rubric", async () => {
  const { phases, reviewers } = fakeReviewers();
  const result = await generateValidationCase([lead], snapshot, reviewers);
  expect(phases.map((p) => p.split(":")[1])).toEqual([
    "discovery",
    "discovery",
    "discovery",
    "deduplication",
    "causality",
    "causality",
    "causality",
  ]);
  expect(result.protocol).toBe("validationbench-v1");
  expect(result.provenance).toEqual([lead.proof]);
  expect(result.bugs).toHaveLength(1);
  const bug = result.bugs[0];
  if (!bug) throw new Error("Missing regression");
  expect(bug.severity).toBe("P1");
  expect(result.validation?.bugs[bug.id]?.votes).toHaveLength(3);
  expect(result.validation?.bugs[bug.id]?.origins).toHaveLength(4);
  await expect(
    generateValidationCase([lead], snapshot, fakeReviewers("P2").reviewers),
  ).rejects.toThrow("No verified P0 or P1");
  await expect(
    generateValidationCase([lead], snapshot, fakeReviewers("P1", false).reviewers),
  ).rejects.toThrow("No verified regression tied");
});

test("dated worker grants cannot look up jobs if expired or from the old protocol", async () => {
  const { reviewDataset } = await import("../src/api/routes/review-dataset.js");
  const { signToken } = await import("../src/lib/signed-token.js");
  const { DATASET_GRANT } = await import("../src/generation/review/types.js");
  const key = {
    id: crypto.randomUUID(),
    orgId: 1,
    userId: 2,
    repoId: 3,
    expires: Date.now() + 10000,
    op: "discover",
  };
  for (const token of [
    signToken(key, "secret", "review-dataset"),
    signToken({ ...key, expires: 0 }, "secret", DATASET_GRANT),
    signToken(key, "wrong", DATASET_GRANT),
  ]) {
    let status = 0;
    await reviewDataset(
      { headers: { authorization: `Bearer ${token}` } } as Parameters<typeof reviewDataset>[0],
      "secret",
      {
        setHeader() {},
        writeHead(code: number) {
          status = code;
        },
        end() {},
      } as unknown as Parameters<typeof reviewDataset>[2],
      {} as Parameters<typeof reviewDataset>[3],
    );
    expect(status).toBe(403);
  }
});

test("approved case IDs are content-addressed; stale decisions and repeat inference are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-dataset-"));
  try {
    const artifacts = new LocalArtifactStore(root);
    const table = new Map<string, { value: unknown; version: number }>();
    const memberRecords: NonNullable<Vault["memberRecords"]> = async (_, f) =>
      f({
        async read<T>(path: string) {
          return structuredClone(table.get(path)) as { value: T; version: number } | undefined;
        },
        async write(path, value, version) {
          expect(table.get(path)?.version ?? 0).toBe(version);
          table.set(path, { value: structuredClone(value), version: version + 1 });
        },
        async destroy(path) {
          table.delete(path);
        },
      });
    const vault = { memberRecords } as Vault;
    const key = { orgId: 1, userId: 2, repoId: 3, id: "fixture" };
    const job = datasetJob(vault, key);
    await job.create({ scope, userGithubId: 8, expires: Date.now() + 60000 });
    const candidate = await generateValidationCase([lead], snapshot, fakeReviewers().reviewers);
    let allowed = false;
    const a = reviewDatasetActivities({
      vault,
      artifacts,
      port: {
        discover: async () => [30],
        mine: async () => ({ original: 7 }),
        generate: async () => {
          await job.updatePull(7, () => ({ candidate }));
          return { ok: true };
        },
        authorizePublish: async () => {
          if (!allowed) throw new Error("Access lost");
        },
      },
    });
    expect(await a.discoverFollowups(key)).toEqual([30]);
    expect(await a.mineFollowup(key, 30)).toEqual({ original: 7 });
    expect(await job.claimInference(7)).toBe(true);
    expect(await job.claimInference(7)).toBe(false);
    await a.generateValidationCase(key, 7, [30]);
    const [first] = await a.listCases(key, [7]);
    if (!first) throw Error("missing case");
    const decision = { accept: [first.id], reject: [] };
    const store = reviewStore(artifacts, 1, 3);
    expect(await store.readCase(first.id)).toBeUndefined();
    await expect(a.publishCases(key, [7], decision)).rejects.toThrow("Access lost");
    allowed = true;
    await job.updatePull(7, () => ({ candidate: { ...candidate, pullNumber: 8 } }));
    await expect(a.publishCases(key, [7], decision)).rejects.toThrow("not part");
    await a.generateValidationCase(key, 7, [30]);
    expect(await a.publishCases(key, [7], decision)).toEqual({
      published: 1,
      declined: 0,
      refused: 0,
    });
    expect((await store.states()).get(first.id)?.state).toBe("accepted");
    expect((await store.readCase(first.id))?.validation).toEqual(candidate.validation);
    const saved = await store.readCase(first.id);
    const bug = saved?.bugs[0];
    if (!saved || !bug) throw new Error("No approved rubric");
    const run = await reviewAttempt(
      {
        id: "attempt",
        reviewer: "fixture",
        novelJudges: ["reviewer-a", "reviewer-b"],
        budgetUsd: 1,
      },
      saved,
      snapshot,
      async (prompt) => {
        expect(prompt).not.toContain("Reverts #7");
        return {
          costUsd: 0,
          text: JSON.stringify({ findings: [{ ...issue, evidence: "return subtotal - fee" }] }),
        };
      },
      [
        async () => ({
          costUsd: 0,
          text: JSON.stringify({
            decisions: [{ finding: 0, bugIds: [bug.id], reason: "Same incorrect total" }],
          }),
        }),
        async () => {
          throw new Error("Known bug should not reach the second judge");
        },
      ],
    );
    await store.saveRun(run);
    expect((await store.results()).runs[0]?.score).toMatchObject({
      recall: 1,
      precision: 1,
      f1: 1,
    });
    await store.decide(first.id, "reject", 2);
    expect((await a.publishCases(key, [7], decision)).refused).toBe(1);
    await job.haltInference();
    expect(await job.claimInference(9)).toBe(false);
    await a.clearDataset(key, [7]);
    expect(table.size).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
