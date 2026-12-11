import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { withEvaluationStore } from "../src/db/evaluations.js";
import { startEvaluation } from "../src/evaluation/lifecycle.js";
import { evaluationPrefix, getEvaluation } from "../src/evaluation/store.js";
import { claimTrial } from "../src/evaluation/trials/claim.js";
import { evaluationInput } from "./support/evaluation-fixture.js";
import { testDatabase } from "./support/site-fixture.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("a hundred concurrent trial claims and saves land in Postgres without snapshot blobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluation-contention-"));
  roots.push(root);
  const database = await testDatabase();
  try {
    const raw = new LocalArtifactStore(root);
    const store = withEvaluationStore(raw, database.db);
    const input = evaluationInput();
    input.tasks = Array.from({ length: 100 }, (_, index) => ({
      runId: "run-one",
      taskId: `task-${index}`,
      bundleKey: "tasks/task.tar.gz",
    }));
    expect(await startEvaluation(store, input)).toBe(100);
    await Promise.all(
      input.tasks.map(async (_, index) => {
        const claim = await claimTrial(store, input, index);
        await claim.startSolver();
        claim.trial.status = "completed";
        claim.trial.rewards = { reward: 1 };
        claim.trial.log = `log-${index}`;
        await claim.save();
      }),
    );
    const run = await getEvaluation(store, input, input.id);
    expect(run?.trials.filter((trial) => trial.status === "completed")).toHaveLength(100);
    expect(run?.trials[42]?.log).toBe("log-42");
    const keys = (await raw.list(evaluationPrefix(input, input.id).slice(0, -1))).map((e) => e.key);
    expect(keys.some((key) => key.includes("/snapshots/"))).toBe(false);
    expect(keys.filter((key) => key.includes("/trials/"))).toHaveLength(100);
  } finally {
    await database.close();
  }
}, 60_000);
