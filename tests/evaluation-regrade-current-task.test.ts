import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { regradeEvaluation } from "../src/api/routes/regrade.js";
import { currentTaskInput, withCurrentLimits } from "../src/api/routes/regrade-current.js";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import type { TaskLimitEdits } from "../src/contracts/task-limits.js";
import { getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { taskToml } from "../src/generation/task/render.js";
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
  await vault.batches.updateInput(input.batchId ?? "", { ...input, tasks: [next] }, input);

  await gradeTrial(store, { ...input, tasks: [next] }, 0, options);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.runId).toBe("harbor:sha256:v2");
  expect(trial?.rewards).toEqual({ reward: 1 });
  // The earlier grade's files stay stored; the trial lists the latest grade's.
  expect(trial?.artifacts.some((name) => name.startsWith("0/grade-"))).toBe(true);
  expect(trial?.artifacts.some((name) => name.startsWith("0/grade/"))).toBe(false);
});

/** A saved evaluation whose trials are all graded and have solver archives. */
async function gradedFixture(change?: (input: EvaluationInput) => void) {
  const fixture = await runnerFixture(separateToml, change);
  await updateEvaluation(fixture.store, fixture.input, fixture.input.id, (run) => {
    for (const trial of run.trials) {
      trial.solverArchiveKey = "evaluations/1/solver/0.tar.gz";
      trial.status = "completed";
    }
  });
  return fixture;
}

test("the regrade route's currentTask swaps in the scope's current task, and refuses a task that is gone", async () => {
  const { store, input, vault } = await gradedFixture();
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  const invoke = async (current: typeof input.tasks, started = true, scope = scopeOf(input)) => {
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
    const dispatched: (typeof input)[] = [];
    await regradeEvaluation(
      {
        artifacts: store,
        vault,
        publicUrl: "https://app.selfbench.test",
        regrade: async (frozen) => {
          dispatched.push(frozen);
          return started;
        },
      },
      req,
      res,
      {
        scope,
        orgId: 1,
        evaluationId: input.id,
        user: { id: 1, githubId: 1, login: "tester" },
        dataset: { select: async () => current },
      },
    );
    return { status, body: JSON.parse(payload) as Record<string, unknown>, started: dispatched };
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
  expect(gone.body.error).toContain("No task can be re-graded");
  expect(gone.started).toEqual([]);

  // A write based on a stale reading of the reservation is refused, not applied.
  expect(await vault.batches.updateInput(input.batchId ?? "", input, input)).toBe(false);

  // A re-grade that can't start leaves the reservation as it was.
  const busy = await invoke([{ ...changed, runId: "harbor:sha256:v3" }], false);
  expect(busy.status).toBe(409);
  const kept = await vault.batches.find(input.batchId ?? "");
  expect(kept?.inputs[0]?.tasks).toEqual([{ ...changed, replaces: old.runId }]);

  // Environment variants and a group's members' tasks aren't what the scope's dataset selects.
  const context = {
    scope: scopeOf(input),
    orgId: 1,
    evaluationId: input.id,
    user: { id: 1, githubId: 1, login: "tester" },
    dataset: { select: async () => [changed] },
  };
  const frozen = { ...input, tasks: [old] };
  const trials = (await getEvaluation(store, input, input.id))?.trials ?? [];
  const environment = {
    ...frozen,
    condition: { id: "c", name: "c", skills: [], environment: { id: 1, name: "e" } },
  };
  expect(await currentTaskInput(environment, trials, [0], context, true)).toEqual({
    error: "A run in an environment can't be re-graded against the current task.",
  });
  expect(
    await currentTaskInput(
      frozen,
      trials,
      [0],
      { ...context, dataset: { select: async () => [] } },
      true,
    ),
  ).toEqual({ error: `${old.taskId} is no longer in this benchmark.` });
  expect(
    await currentTaskInput(frozen, trials, [0], { ...context, scope: { groupId: 1 } }, true),
  ).toEqual({
    error: "A repository group's tasks can't be re-graded against their current version.",
  });
});

test("a version with other limits counts as a change, and raises what bounds its trials", async () => {
  const { input } = await gradedFixture();
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  const swap = (limits: TaskLimitEdits) => {
    const task = { ...old, runId: "harbor:sha256:v2", limits };
    return withCurrentLimits(input, { ...input, tasks: [task] }, [0], undefined);
  };
  expect(swap({}).changed).toBe(false);
  const longer = swap({ testMinutes: 90 });
  expect(longer.changed).toBe(true);
  expect(longer.input).toMatchObject({ testMinutes: 90, tasks: [{ limits: { testMinutes: 90 } }] });
});

test("a task's trials on every harness are graded together against its current version", async () => {
  const { store, input, vault } = await gradedFixture((made) => {
    made.harnesses = ["codex", "pi"];
  });
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  const changed = { ...old, runId: "harbor:sha256:v2", bundleKey: "bundles/v2.tar.gz" };
  const dispatched: number[][] = [];
  const call = async (named = true) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: () => {},
    } as unknown as ServerResponse;
    await regradeEvaluation(
      {
        artifacts: store,
        vault,
        publicUrl: "https://app.selfbench.test",
        regrade: async (_frozen, indices) => {
          dispatched.push(indices);
          return true;
        },
      },
      Object.assign(
        Readable.from([JSON.stringify({ currentTask: true, ...(named ? { trials: [0] } : {}) })]),
        {
          method: "POST",
          headers: { origin: "https://app.selfbench.test", "content-type": "application/json" },
        },
      ) as unknown as IncomingMessage,
      res,
      {
        scope: scopeOf(input),
        orgId: 1,
        evaluationId: input.id,
        user: { id: 1, githubId: 1, login: "tester" },
        dataset: { select: async () => [changed] },
      },
    );
    return status;
  };

  expect(await call()).toBe(202);
  expect(dispatched).toEqual([[0, 1]]);

  // The sibling isn't finished, so neither is graded.
  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[1]) run.trials[1].status = "running";
  });
  expect(await call()).toBe(409);
  expect(dispatched).toHaveLength(1);
  expect(await call(false)).toBe(409);
  expect(dispatched).toHaveLength(1);
});
