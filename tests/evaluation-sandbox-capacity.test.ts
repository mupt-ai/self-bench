import { expect, test } from "bun:test";
import { trialTimeouts } from "../src/contracts/agent-limit.js";
import { startEvaluation } from "../src/evaluation/lifecycle.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { executeTrial } from "../src/evaluation/trials/runner.js";
import { taskToml } from "../src/generation/task/render.js";
import { SandboxCapacityError } from "../src/sandbox/contracts.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv, seedAgentPatch } from "./support/fake-task-env.js";

const separateToml = taskToml({
  taskId: "decoupled-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 42,
});

const SAMPLE_PATCH =
  "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new\n";

test("capacity requeues a refused solver and later retries only the refused verifier", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  await startEvaluation(store, input);
  const options = { env: {}, vault, gateway: testGateway(), retry: false };
  const full = createFakeTaskEnv({
    onStart: () => {
      throw new SandboxCapacityError("full");
    },
  });
  const refusal = { type: SandboxCapacityError.type, nonRetryable: true };
  const current = async () => (await getEvaluation(store, input, input.id))?.trials[0];
  await expect(
    executeTrial(store, input, 0, { ...options, taskEnvFactory: full.factory }),
  ).rejects.toMatchObject(refusal);
  const queued = await current();
  expect(queued?.status).toBe("queued");
  expect(queued?.claim).toBeUndefined();
  expect(queued?.solverStartedAt).toBeUndefined();
  expect(queued?.finishedAt).toBeUndefined();

  const free = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
      else seedAgentPatch(files, SAMPLE_PATCH);
    },
  });
  await executeTrial(store, input, 0, { ...options, taskEnvFactory: free.factory });
  const solved = await current();
  expect(solved?.solverArchiveKey).toBeString();
  await expect(
    gradeTrial(store, input, 0, { ...options, taskEnvFactory: full.factory }),
  ).rejects.toMatchObject(refusal);
  expect((await current())?.status).toBe("running");
  expect((await current())?.solverArchiveKey).toBe(solved?.solverArchiveKey);
  await gradeTrial(store, input, 0, { ...options, taskEnvFactory: free.factory });
  expect((await current())?.status).toBe("completed");
  expect(free.starts.map(({ options }) => options.timeoutMs)).toEqual([
    trialTimeouts(input).harborMs,
    trialTimeouts(input).harborMs,
  ]);
});

test("capacity errors after agent dispatch cannot requeue paid work", async () => {
  const { store, input, vault } = await runnerFixture();
  await startEvaluation(store, input);
  let dispatched = false;
  const fake = createFakeTaskEnv({
    onExec: async (command) => {
      if (command.includes("codex exec")) {
        dispatched = true;
        throw new SandboxCapacityError("late refusal");
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  await executeTrial(store, input, 0, {
    vault,
    env: {},
    gateway: testGateway(),
    taskEnvFactory: fake.factory,
    retry: true,
  });
  expect(dispatched).toBe(true);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.status).toBe("failed");
  expect(trial?.solverStartedAt).toBeString();
});
