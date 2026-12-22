import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import type { Candidate } from "../src/code-review/history/index.js";
import { reviewStore } from "../src/code-review/store.js";
import type { Vault } from "../src/db/vault.js";
import { reviewDatasetActivities } from "../src/generation/review/activities.js";
import { checkDecision } from "../src/generation/review/decision.js";
import { datasetJob } from "../src/generation/review/job.js";
import { rankPulls } from "../src/generation/review/ranking.js";
import { scopeProblem } from "../src/generation/review/scope.js";
import type { DatasetScope } from "../src/generation/review/types.js";

const scope: DatasetScope = {
  repository: "org/project",
  githubId: 7,
  sources: ["frozen"],
  pullNumbers: [30],
  scanLimit: 5,
  concurrency: 2,
  verify: false,
};
const candidate: Candidate = {
  pullNumber: 7,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  confidence: "high",
  source: "incident",
  proof: { fixPullNumber: 30, fixSha: "f".repeat(40), method: "explicit" },
  bug: {
    path: "pay.py",
    line: 3,
    mechanism: "fee subtracted",
    impact: "underpayment",
    evidence: "fix adds fee",
  },
};

test("nominations lead a bounded, deduplicated mix of feeds", () => {
  expect(
    rankPulls({ frozen: [30], feedback: [1, 2, 3, 4, 5], fix: [30, 8], incident: [7, -1] }, 5),
  ).toEqual([30, 1, 7, 2, 8]);
  expect(scopeProblem({ ...scope, sources: ["fix"] })).toBeDefined();
  expect(scopeProblem({ ...scope, concurrency: 9 })).toBeDefined();
});
test("decisions cover each version exactly once", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  for (const reject of [[], ["a"], ["stale"], ["b", "b"]])
    expect(checkDecision(rows, { accept: ["a"], reject })).toBeDefined();
  expect(checkDecision(rows, { accept: ["a"], reject: ["b"] })).toBeUndefined();
});
test("private fix record yields the reviewed PR, only the inspected rubric can be published", async () => {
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
    const unused = async () => {
      throw Error("unexpected GitHub call");
    };
    const { workflows: a } = reviewDatasetActivities({
      vault,
      artifacts,
      port: {
        discover: unused,
        trace: unused,
        archive: unused,
        reconstruct: async () => ({ candidates: [candidate] }),
        validate: async () => ({ ok: true }),
      },
    });
    const frozen = await a.freezeScope(key);
    expect(await a.freezeScope(key)).toEqual(frozen);
    expect(frozen.settings).not.toHaveProperty("repository");
    expect(await a.discoverPulls(key, "frozen")).toEqual([30]);
    await a.reconstructPull(key, 30);
    const rows = await a.listCases(key, [30]);
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (!first) throw Error("missing case");
    expect(first.pull).toBe(7);
    const decision = { accept: [first.id], reject: [] };
    const store = reviewStore(artifacts, 1, 3);
    expect(await store.readCase(first.id)).toBeUndefined();
    await job.updatePull(30, () => ({
      candidates: [{ ...candidate, bug: { ...candidate.bug, impact: "changed" } }],
    }));
    await expect(a.publishCases(key, [30], decision)).rejects.toThrow("not part");
    await a.reconstructPull(key, 30);
    expect(await a.publishCases(key, [30], decision)).toEqual({
      published: 1,
      declined: 0,
      refused: 0,
    });
    expect((await store.states()).get(first.id)?.state).toBe("accepted");
    await store.decide(first.id, "reject", 2);
    expect((await a.publishCases(key, [30], decision)).refused).toBe(1);
    await a.clearDataset(key, [30]);
    expect(table.size).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
