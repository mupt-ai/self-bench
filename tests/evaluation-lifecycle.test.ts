import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { withEvaluationStore } from "../src/db/evaluations.js";
import { createEvaluationActivities } from "../src/evaluation/activities.js";
import { getEvaluation, initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { runCommand } from "../src/lib/process.js";
import { credentialedInput, evaluationInput } from "./support/evaluation-fixture.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { stubPiBootstrap } from "./support/stub-pi-bootstrap.js";
import { type TestDatabase, testDatabase } from "./support/test-database.js";

stubPiBootstrap();

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(async () => {
  await database.close();
});

test("multiple tasks and harnesses run once each; a zero score still completes", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluation-matrix-"));
  try {
    const store = withEvaluationStore(new LocalArtifactStore(join(root, "store")), database.db);
    const vault = memoryVault();
    const input = await credentialedInput(vault, (value) => {
      value.harnesses = ["codex", "pi"];
      value.tasks.push({ runId: "run-one", taskId: "task-two", bundleKey: "tasks/task.tar.gz" });
    });
    await mkdir(join(root, "task", "tests"), { recursive: true });
    await writeFile(join(root, "task", "task.toml"), 'version = "1.0"\n');
    await writeFile(join(root, "task", "tests", "test.sh"), "#!/bin/sh\n");
    await runCommand("tar", ["-czf", join(root, "bundle.tar.gz"), "-C", join(root, "task"), "."]);
    await store.put(
      "tasks/task.tar.gz",
      await readFile(join(root, "bundle.tar.gz")),
      "application/gzip",
    );
    await saveEvaluation(store, initialEvaluation(input, "Test"));
    const ranAgents: string[] = [];
    const fake = createFakeTaskEnv({
      files: { "/logs/verifier/reward.txt": "0\n" },
      onExec: (cmd) => {
        if (cmd.includes("codex exec")) ranAgents.push("codex");
        if (cmd.includes("pi --print")) ranAgents.push("pi");
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
    expect(ranAgents).toEqual(["codex", "pi", "codex", "pi"]);
    const run = await getEvaluation(store, input, input.id);
    expect(run?.status).toBe("completed");
    expect(run?.trials.map((trial) => trial.rewards.reward)).toEqual([0, 0, 0, 0]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("worker interruption finalizes persisted progress without rerunning the solver", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluation-interrupted-"));
  try {
    const store = withEvaluationStore(new LocalArtifactStore(root), database.db);
    const input = evaluationInput();
    const run = initialEvaluation(input, "Test");
    run.status = "running";
    if (run.trials[0]) run.trials[0].status = "running";
    await saveEvaluation(store, run);
    const activities = createEvaluationActivities(store);
    await activities.failSolverEvaluation(input);
    const failed = await getEvaluation(store, input, input.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toContain("cleanup");
    expect(failed?.trials[0]?.status).toBe("failed");
    const revision = failed?.revision;
    await activities.failSolverEvaluation(input);
    expect((await getEvaluation(store, input, input.id))?.revision).toBe(revision);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an already-cancelled evaluation does not invoke a solver", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluation-cancelled-"));
  try {
    const store = withEvaluationStore(new LocalArtifactStore(root), database.db);
    const vault = memoryVault();
    const input = await credentialedInput(vault);
    await saveEvaluation(store, initialEvaluation(input, "Test"));
    const controller = new AbortController();
    controller.abort();
    const fake = createFakeTaskEnv();
    await runEvaluation(store, input, {
      env: {},
      vault,
      signal: controller.signal,
      taskEnvFactory: fake.factory,
    });
    expect(fake.starts).toHaveLength(0);
    expect((await getEvaluation(store, input, input.id))?.status).toBe("failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
