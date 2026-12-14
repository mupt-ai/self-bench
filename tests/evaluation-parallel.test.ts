import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { withEvaluationStore } from "../src/db/evaluations.js";
import { failTrial, finishEvaluation, startEvaluation } from "../src/evaluation/lifecycle.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { trialInput } from "../src/evaluation/trials/input.js";
import { executeTrial } from "../src/evaluation/trials/runner.js";
import { runCommand } from "../src/lib/process.js";
import { credentialedInput } from "./support/evaluation-fixture.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { stubPiBootstrap } from "./support/stub-pi-bootstrap.js";
import { type TestDatabase, testDatabase } from "./support/test-database.js";

stubPiBootstrap();

const gateway = testGateway();
let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(async () => {
  await database.close();
});

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** A started four-trial evaluation (two tasks, two harnesses) over one task bundle. */
async function started() {
  const root = await mkdtemp(join(tmpdir(), "evaluation-parallel-"));
  directories.push(root);
  await mkdir(join(root, "task", "tests"), { recursive: true });
  await writeFile(join(root, "task", "task.toml"), 'version = "1.0"\n');
  await writeFile(join(root, "task", "tests", "test.sh"), "#!/bin/sh\n");
  await runCommand("tar", ["-czf", join(root, "task.tar.gz"), "-C", join(root, "task"), "."]);
  const store = withEvaluationStore(new LocalArtifactStore(join(root, "store")), database.db);
  const vault = memoryVault();
  const input = await credentialedInput(vault, (value) => {
    value.harnesses = ["codex", "pi"];
    value.tasks.push({ runId: "run-one", taskId: "task-two", bundleKey: "tasks/task.tar.gz" });
    for (const task of value.tasks) task.bundleKey = "tasks/task.tar.gz";
  });
  await store.put(
    "tasks/task.tar.gz",
    await readFile(join(root, "task.tar.gz")),
    "application/gzip",
  );
  expect(await startEvaluation(store, input)).toBe(4);
  return { store, vault, input };
}

function fakeSandbox(gate: () => Promise<void> = async () => {}) {
  let count = 0;
  return createFakeTaskEnv({
    onStart: async (opts, files) => {
      const idx = count++;
      opts.onLog?.(`Running ${idx + 1}`);
      await gate();
      files.set("/logs/verifier/reward.txt", Buffer.from(`${idx}\n`));
    },
  });
}

test("trials running at once each keep their own progress and result", async () => {
  const { store, vault, input } = await started();
  let release = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fake = fakeSandbox(async () => {
    if (fake.starts.length === 4) release();
    await barrier;
  });
  const options = {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
    pollMs: 1,
    progressMs: 0,
  };
  await Promise.all(
    [0, 1, 2, 3].map((index) => executeTrial(store, trialInput(input, index), index, options)),
  );
  await finishEvaluation(store, input);
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("completed");
  expect(run?.trials.map((trial) => trial.status)).toEqual(Array(4).fill("completed"));
  expect(new Set(run?.trials.map((trial) => trial.rewards.reward))).toEqual(new Set([0, 1, 2, 3]));
  expect(run?.trials.every((trial) => trial.log.includes("Running"))).toBe(true);
});

test("a trial never runs its solver twice, and a trial failed elsewhere stays failed", async () => {
  const { store, vault, input } = await started();
  let failedElsewhere = Promise.resolve();
  const fake = fakeSandbox(async () => {
    failedElsewhere = failTrial(store, input, 0);
    await failedElsewhere;
  });
  await executeTrial(store, input, 0, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
  await expect(
    executeTrial(store, input, 0, { env: {}, vault, taskEnvFactory: fake.factory, gateway }),
  ).rejects.toThrow("refusing to repeat model spend");
  expect(fake.starts).toHaveLength(1);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.status).toBe("failed");
  expect(trial?.error).toContain("timed out");
  await expect(startEvaluation(store, input)).rejects.toThrow("refusing to repeat model spend");
});

test("a trial whose setup failed before the solver ran is retried, and its last attempt records why", async () => {
  const { store, vault, input } = await started();
  const fake = fakeSandbox();
  let failures = 1;
  const origFind = vault.credentials.find.bind(vault.credentials);
  vault.credentials.find = async (...args) => {
    if (failures-- > 0) throw new Error("transient vault timeout");
    return await origFind(...args);
  };
  const options = { env: {}, vault, taskEnvFactory: fake.factory, gateway, retry: true };
  await expect(executeTrial(store, trialInput(input, 0), 0, options)).rejects.toThrow(
    "transient vault timeout",
  );
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.status).toBe("queued");
  await executeTrial(store, trialInput(input, 0), 0, options);
  failures = 1;
  await executeTrial(store, trialInput(input, 1), 1, { ...options, retry: false });
  const trials = (await getEvaluation(store, input, input.id))?.trials;
  expect(trials?.slice(0, 2).map((trial) => trial.status)).toEqual(["completed", "failed"]);
  expect(trials?.[1]?.error).toBe("transient vault timeout");
  expect(fake.starts).toHaveLength(1);
});

test("a trial whose worker was lost before its solver started runs on the next attempt", async () => {
  const { store, vault, input } = await started();
  const fake = fakeSandbox();
  const stalled = Promise.withResolvers<void>();
  const setUp = Promise.withResolvers<void>();
  let first = true;
  const origFind = vault.credentials.find.bind(vault.credentials);
  vault.credentials.find = async (...args) => {
    if (first) {
      first = false;
      setUp.resolve();
      await stalled.promise;
    }
    return await origFind(...args);
  };
  const lost = executeTrial(store, input, 0, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
  });
  await setUp.promise;
  await executeTrial(store, input, 0, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
  stalled.resolve();
  await expect(lost).rejects.toThrow("refusing to repeat model spend");
  expect(fake.starts).toHaveLength(1);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.status).toBe("completed");
  expect(trial?.solverStartedAt).toBeString();
});

test("a trial whose worker was lost after its solver started is not run again", async () => {
  const { store, vault, input } = await started();
  const solving = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const fake = fakeSandbox(async () => {
    solving.resolve();
    await finished.promise;
  });
  const first = executeTrial(store, input, 0, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
  });
  await solving.promise;
  await expect(
    executeTrial(store, input, 0, { env: {}, vault, taskEnvFactory: fake.factory, gateway }),
  ).rejects.toThrow("refusing to repeat model spend");
  finished.resolve();
  await first;
  expect(fake.starts).toHaveLength(1);
});

test("a stopping worker hands a trial in setup to the next attempt, but runs its last attempt", async () => {
  const { store, vault, input } = await started();
  const fake = fakeSandbox();
  const stopping = new AbortController();
  let abortOnce = true;
  const origFind = vault.credentials.find.bind(vault.credentials);
  vault.credentials.find = async (...args) => {
    if (abortOnce) {
      abortOnce = false;
      stopping.abort();
    }
    return await origFind(...args);
  };
  const options = {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
    retry: true,
    stopping: stopping.signal,
  };
  await expect(executeTrial(store, input, 0, options)).rejects.toThrow(
    "Worker stopped before the solver started",
  );
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.status).toBe("queued");
  expect(trial?.claim).toBeUndefined();
  expect(fake.starts).toHaveLength(0);
  await executeTrial(store, input, 0, { ...options, retry: false });
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.status).toBe("completed");
});

test("a worker that stops once a solver has started leaves that solver running", async () => {
  const { store, vault, input } = await started();
  const stopping = new AbortController();
  let aborted: boolean | undefined;
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      stopping.abort();
      aborted = opts.signal?.aborted;
      files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
  });
  await executeTrial(store, input, 0, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
    retry: true,
    stopping: stopping.signal,
  });
  expect(aborted).toBe(false);
  expect(fake.starts).toHaveLength(1);
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.status).toBe("completed");
});
