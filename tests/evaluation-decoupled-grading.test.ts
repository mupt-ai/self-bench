import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { regradeEvaluation } from "../src/api/routes/regrade.js";
import { loadWorkerConfig } from "../src/contracts/config/index.js";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import { startEvaluation } from "../src/evaluation/lifecycle.js";
import { getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { executeTrial } from "../src/evaluation/trials/runner.js";
import { evaluationWorkerActivities } from "../src/evaluation/worker.js";
import { taskToml } from "../src/generation/task/render.js";
import { VerifierTimeoutError } from "../src/harnesses/native/verifier.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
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

test("separate-verifier trial decouples solve from grade, persists agent.patch, and isolates verifier network", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  let restoredPatch = "";

  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier")) {
        files.set("/logs/verifier/test-stdout.txt", Buffer.from("all tests passed\n"));
        files.set(
          "/logs/verifier/reward.json",
          Buffer.from(JSON.stringify({ reward: 1, patch_applied: 1 })),
        );
      } else {
        seedAgentPatch(files, SAMPLE_PATCH);
      }
    },
    onExec: async (cmd, _opts, _files, record) => {
      if (cmd.includes("/tests/test.sh")) {
        const up = record.uploads.find((u) => u.remoteDir === "/logs/artifacts");
        if (up) {
          restoredPatch = await readFile(
            join(up.localDir, "opt", "selfbench", "agent.patch"),
            "utf8",
          );
        }
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });

  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    pollMs: 5,
    progressMs: 0,
  });
  expect(fake.starts).toHaveLength(2);
  expect(restoredPatch).toBe(SAMPLE_PATCH);
  expect(fake.starts[1]?.options.network).toEqual({ mode: "no-network" });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("completed");
  const trial = run?.trials[0];
  expect(trial?.rewards).toEqual({ reward: 1, patch_applied: 1 });
  expect(trial?.solverArchiveKey).toContain("/solver/0.tar.gz");
  expect(trial?.gradedAt).toBeTruthy();
  expect(trial?.artifacts).toContain("0/agent.patch");
  expect(trial?.artifacts.some((name) => name.endsWith("config.json"))).toBe(false);
  expect(trial?.log).toContain("all tests passed");
});

test("verifier crash preserves solver artifacts so re-grade succeeds without re-running solver or needing model key", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  await startEvaluation(store, input);

  let solveCalls = 0;
  let gradeCalls = 0;
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier")) {
        gradeCalls += 1;
        if (gradeCalls === 1) throw new Error("OOMKilled");
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
      } else {
        solveCalls += 1;
        seedAgentPatch(files, SAMPLE_PATCH);
      }
    },
  });

  const outcome = await executeTrial(store, input, 0, {
    env: {},
    vault,
    gateway: testGateway(),
    taskEnvFactory: fake.factory,
  });
  expect(outcome.needsGrading).toBe(true);
  await gradeTrial(store, input, 0, {
    env: {},
    vault,
    gateway: testGateway(),
    taskEnvFactory: fake.factory,
  });
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.status).toBe("failed");

  // Delete the solver model key; re-grading still succeeds using only the sandbox credential.
  await vault.credentials.remove(1, input.credentials?.modelCredentialId ?? "");
  await gradeTrial(store, input, 0, {
    env: {},
    vault,
    gateway: testGateway(),
    taskEnvFactory: fake.factory,
  });

  const recovered = await getEvaluation(store, input, input.id);
  expect(solveCalls).toBe(1);
  expect(gradeCalls).toBe(2);
  expect(recovered?.trials[0]?.status).toBe("completed");
  expect(recovered?.trials[0]?.error).toBeUndefined();
  expect(recovered?.trials[0]?.rewards).toEqual({ reward: 1 });

  // A failing on-demand re-grade of an already-completed trial preserves its completed score.
  const crashing = createFakeTaskEnv({
    onStart: () => {
      throw new Error("transient crash");
    },
  });
  await expect(
    gradeTrial(store, input, 0, {
      env: {},
      vault,
      gateway: testGateway(),
      taskEnvFactory: crashing.factory,
    }),
  ).rejects.toThrow("transient crash");
  const preserved = await getEvaluation(store, input, input.id);
  expect(preserved?.trials[0]?.status).toBe("completed");
  expect(preserved?.trials[0]?.rewards).toEqual({ reward: 1 });
});

test("a grade that finishes after its solver archive was purged leaves the trial purged", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  await startEvaluation(store, input);
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
      else seedAgentPatch(files, SAMPLE_PATCH);
    },
    onExec: async (cmd) => {
      // A purge (purgeTrials) commits while the verifier runs.
      if (cmd.includes("/tests/test.sh"))
        await updateEvaluation(store, input, input.id, (run) => {
          delete run.trials[0]?.solverArchiveKey;
        });
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const options = { env: {}, vault, gateway: testGateway(), taskEnvFactory: fake.factory };
  expect((await executeTrial(store, input, 0, options)).needsGrading).toBe(true);
  await gradeTrial(store, input, 0, options);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.solverArchiveKey).toBeUndefined();
  expect(trial?.gradedAt).toBeUndefined();
  expect(trial?.rewards).toEqual({});
});

test("verifier timeout during regrade records reward 0 and verifierTimedOut", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (!opts.source.taskName.endsWith("-verifier")) {
        seedAgentPatch(files, SAMPLE_PATCH);
      }
    },
    onExec: (cmd) => {
      if (cmd.includes("/tests/test.sh")) {
        throw new VerifierTimeoutError("Verifier execution timed out after 600 seconds");
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });

  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("completed");
  expect(run?.trials[0]?.verifierTimedOut).toBe(true);
  expect(run?.trials[0]?.rewards).toEqual({ reward: 0 });
});

test("the worker polling the Harbor queue can grade solver trials", async () => {
  const { store } = await runnerFixture(separateToml);
  const { harbor, workflows } = evaluationWorkerActivities({
    artifacts: store,
    config: loadWorkerConfig({}),
    stopping: new AbortController().signal,
  });

  expect(harbor).toHaveProperty("gradeSolverTrial", expect.any(Function));
  expect(workflows).not.toHaveProperty("gradeSolverTrial");
});

test("regrade route dispatches regradable trials and rejects trials without solver archives", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const invoke = async (
    body: string,
    regrade: (i: typeof input, idx: number[]) => Promise<boolean>,
  ) => {
    const req = Object.assign(Readable.from([body]), {
      method: "POST",
      headers: { origin: "https://app.selfbench.test", "content-type": "application/json" },
    }) as unknown as IncomingMessage;
    let status = 0;
    let payload = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => {
        payload = String(chunk ?? "");
      },
    } as unknown as ServerResponse;
    await regradeEvaluation(
      { artifacts: store, vault, publicUrl: "https://app.selfbench.test", regrade },
      req,
      res,
      {
        scope: scopeOf(input),
        orgId: 1,
        evaluationId: input.id,
        user: { id: 1, githubId: 1, login: "tester" },
      },
    );
    return { status, body: JSON.parse(payload) as Record<string, unknown> };
  };

  const started: number[][] = [];
  expect(
    (
      await invoke("", async (_i, idx) => {
        started.push(idx);
        return true;
      })
    ).status,
  ).toBe(409);

  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) {
      run.trials[0].solverArchiveKey = "evaluations/1/solver/0.tar.gz";
      run.trials[0].status = "running";
    }
  });
  expect(
    (
      await invoke(JSON.stringify({ trials: [0] }), async (_i, idx) => {
        started.push(idx);
        return true;
      })
    ).status,
  ).toBe(409);

  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) run.trials[0].status = "failed";
  });
  expect((await invoke(JSON.stringify({ trials: [0] }), async () => false)).status).toBe(409);
  const after = await invoke(JSON.stringify({ trials: [0] }), async (_i, idx) => {
    started.push(idx);
    return true;
  });
  expect(after.status).toBe(202);
  expect(after.body).toEqual({ id: input.id, trials: [0] });
  expect(started).toEqual([[0]]);
});

test("a lost patch leaves an unscored failure, not a regradable zero", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const fake = createFakeTaskEnv();
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(fake.starts).toHaveLength(1);
  expect(trial?.status).toBe("failed");
  expect(trial?.error).toContain("agent.patch");
  expect(trial?.solverArchiveKey).toBeUndefined();
  expect(trial?.rewards.reward).toBeUndefined();
});
