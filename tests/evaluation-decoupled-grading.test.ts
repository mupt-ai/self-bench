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
import { createFakeTaskEnv } from "./support/fake-task-env.js";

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
        files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from(SAMPLE_PATCH));
        files.set("/logs/artifacts/opt/selfbench/agent-base", Buffer.from("tree1\ntree2\n"));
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
        files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from(SAMPLE_PATCH));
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
      else files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from(SAMPLE_PATCH));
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
        files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from(SAMPLE_PATCH));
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

test("a re-grade against the current task grades with its files and moves the trial to its version", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
      else files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from(SAMPLE_PATCH));
    },
  });
  const options = { env: {}, vault, gateway: testGateway(), taskEnvFactory: fake.factory };
  await runEvaluation(store, input, { ...options, pollMs: 5, progressMs: 0 });

  // The task is replaced: a new bundle under a new run ID, which the old trial's result doesn't name.
  const bundleKey = `${old.bundleKey}.v2`;
  await store.put(
    bundleKey,
    (await store.getByKey(old.bundleKey)) ?? Buffer.alloc(0),
    "application/gzip",
  );
  const next = { ...old, runId: "harbor:sha256:v2", bundleKey, replaces: old.runId };

  // A trial runs only what its batch reserved, so the other version is refused until the batch names it.
  await expect(gradeTrial(store, { ...input, tasks: [next] }, 0, options)).rejects.toThrow(
    "does not match the reserved batch",
  );
  const batch = await vault.batches.find(input.batchId ?? "");
  await vault.batches.updateInputs(input.batchId ?? "", [
    { ...(batch?.inputs[0] ?? input), tasks: [next] },
  ]);

  await gradeTrial(store, { ...input, tasks: [next] }, 0, options);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.runId).toBe("harbor:sha256:v2");
  expect(trial?.rewards).toEqual({ reward: 1 });
  // The earlier grade's files stay stored; the trial lists the latest grade's.
  expect(trial?.artifacts.some((name) => name.startsWith("0/grade-"))).toBe(true);
  expect(trial?.artifacts.some((name) => name.startsWith("0/grade/"))).toBe(false);
});

test("the regrade route's currentTask swaps in the scope's current task, and refuses a task that is gone", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) {
      run.trials[0].solverArchiveKey = "evaluations/1/solver/0.tar.gz";
      run.trials[0].status = "completed";
    }
  });
  const invoke = async (current: typeof input.tasks) => {
    const req = Object.assign(Readable.from([JSON.stringify({ currentTask: true })]), {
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
    const started: (typeof input)[] = [];
    await regradeEvaluation(
      {
        artifacts: store,
        vault,
        publicUrl: "https://app.selfbench.test",
        regrade: async (frozen) => {
          started.push(frozen);
          return true;
        },
      },
      req,
      res,
      {
        scope: scopeOf(input),
        orgId: 1,
        evaluationId: input.id,
        user: { id: 1, githubId: 1, login: "tester" },
        currentTasks: async () => current,
      },
    );
    return { status, body: JSON.parse(payload) as Record<string, unknown>, started };
  };

  const changed = { ...old, runId: "harbor:sha256:v2", bundleKey: "bundles/v2.tar.gz" };
  const same = await invoke([old]);
  expect(same.status).toBe(202);
  expect(same.started[0]?.tasks).toEqual(input.tasks);

  const swapped = await invoke([changed]);
  expect(swapped.status).toBe(202);
  expect(swapped.started[0]?.tasks).toEqual([{ ...changed, replaces: old.runId }]);
  // The batch's reservation names the swapped task, so the worker's trial matches it.
  const reserved = await vault.batches.find(input.batchId ?? "");
  expect(reserved?.inputs[0]?.tasks).toEqual([{ ...changed, replaces: old.runId }]);

  const gone = await invoke([{ ...old, taskId: "other-task" }]);
  expect(gone.status).toBe(409);
  expect(gone.body.error).toContain("no longer in this benchmark");
  expect(gone.started).toEqual([]);
});
