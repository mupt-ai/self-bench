import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { regradeEvaluation } from "../src/api/routes/regrade.js";
import { LOCAL_DOCKER_SANDBOX } from "../src/contracts/config/providers.js";
import { evaluationTaskKey } from "../src/contracts/evaluation.js";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import type { TaskLimitEdits } from "../src/contracts/task-limits.js";
import { getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { summarizable } from "../src/evaluation/summaries/model-summary.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { importTrialOutput } from "../src/evaluation/trials/import-output.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { taskToml } from "../src/generation/task/render.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

const separateToml = taskToml({
  taskId: "decoupled-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 42,
});
const JUDGE = { variables: ["OPENAI_API_KEY"], required: ["OPENAI_API_KEY"] };

/** A finished trial of a run whose trials hold saved files; `judged` gives its task an LLM judge. */
async function fixture(judged = false, change?: (input: EvaluationInput) => void) {
  const made = await runnerFixture(separateToml, (input) => {
    const [task] = input.tasks;
    if (judged && task) task.judge = JUDGE;
    change?.(input);
  });
  await updateEvaluation(made.store, made.input, made.input.id, (run) => {
    for (const trial of run.trials) {
      trial.status = "completed";
      trial.modelVerified = true;
      trial.apiCostUsd = 0.1;
    }
  });
  await importTrialOutput(
    made.store,
    made.input,
    made.input.id,
    0,
    { files: { "app/feedback.md": "feedback" }, source: "test" },
    "avyay",
  );
  return made;
}

type Made = Awaited<ReturnType<typeof fixture>>;

/** Calls the regrade route as org 1's member 1; `started` says whether the workflow starts. */
async function regrade(
  made: Made,
  body: unknown,
  options: {
    started?: boolean;
    current?: EvaluationInput["tasks"];
    userId?: number;
    limits?: TaskLimitEdits;
  } = {},
) {
  const dispatched: EvaluationInput[] = [];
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
    {
      artifacts: made.store,
      vault: made.vault,
      publicUrl: "https://app.selfbench.test",
      env: {},
      regrade: async (input) => {
        dispatched.push(input);
        return options.started ?? true;
      },
    },
    Object.assign(Readable.from([JSON.stringify(body)]), {
      method: "POST",
      headers: { origin: "https://app.selfbench.test", "content-type": "application/json" },
    }) as unknown as IncomingMessage,
    res,
    {
      scope: scopeOf(made.input),
      orgId: 1,
      evaluationId: made.input.id,
      user: { id: options.userId ?? 1, githubId: 1, login: "tester" },
      dataset: {
        select: async () => options.current ?? made.input.tasks,
        limits: async () =>
          new Map(
            made.input.tasks.map((task) => [
              evaluationTaskKey(task.runId, task.taskId),
              options.limits ?? {},
            ]),
          ),
      },
    },
  );
  return { status, body: JSON.parse(payload) as Record<string, unknown>, dispatched };
}

const reserved = async (made: Made) =>
  (await made.vault.batches.find(made.input.batchId ?? ""))?.inputs[0]?.credentials;
const create = (made: Made, orgId: number, kind: string) =>
  made.vault.credentials.create(
    orgId,
    { name: kind, kind, auth: "api-key", value: `${kind}-secret` } as never,
    {},
  );

test("a re-grade may name a sandbox credential, which the batch then reserves", async () => {
  const made = await fixture();
  const before = await reserved(made);
  const sandbox = await create(made, 1, "e2b");

  const accepted = await regrade(made, { sandboxCredentialId: sandbox.id });
  expect(accepted.status).toBe(202);
  expect(accepted.dispatched[0]?.credentials).toEqual({
    ...before,
    sandboxCredentialId: sandbox.id,
  } as never);
  expect(await reserved(made)).toEqual(accepted.dispatched[0]?.credentials);
  // A write based on the earlier reservation is refused, so concurrent re-grades don't clobber.
  expect(
    await made.vault.batches.updateInput(made.input.batchId ?? "", made.input, made.input),
  ).toBe(false);

  // A re-grade that can't start leaves the reservation as it was.
  const other = await create(made, 1, "e2b");
  const busy = await regrade(made, { sandboxCredentialId: other.id }, { started: false });
  expect(busy.status).toBe(409);
  expect((await reserved(made))?.sandboxCredentialId).toBe(sandbox.id);
});

test("a credential another organization owns, or of another provider, grades nothing", async () => {
  const made = await fixture(true);
  const before = await reserved(made);
  const refusals = [
    [{ sandboxCredentialId: (await create(made, 2, "e2b")).id }, "matching sandbox credential"],
    [{ sandboxCredentialId: (await create(made, 1, "daytona")).id }, "matching sandbox credential"],
    [{ sandboxCredentialId: crypto.randomUUID() }, "matching sandbox credential"],
    [{ sandboxCredentialId: "managed-sandbox" }, "platform Modal credentials"],
    [{ sandboxCredentialId: LOCAL_DOCKER_SANDBOX }, "Docker sandboxes are not enabled"],
    [{ judgeCredentialId: (await create(made, 2, "openai")).id }, "select a judge credential"],
    [{ judgeCredentialId: crypto.randomUUID() }, "select a judge credential"],
    [{ judgeCredentialId: (await create(made, 1, "e2b")).id }, "judge credential must be"],
    [{ judgeCredentialId: "not-a-uuid" }, "Invalid regrade request body"],
    [{ unknown: true }, "Invalid regrade request body"],
  ] as [Record<string, unknown>, string][];
  for (const [body, message] of refusals) {
    const reply = await regrade(made, body);
    expect(reply.status).toBe(400);
    expect(String(reply.body.error)).toContain(message);
    expect(reply.dispatched).toEqual([]);
  }
  expect(await reserved(made)).toEqual(before);

  // Tasks with no judge have no use for a judge credential.
  const plain = await fixture();
  const reply = await regrade(plain, { judgeCredentialId: (await create(plain, 1, "openai")).id });
  expect(reply.status).toBe(400);
  expect(reply.body.error).toBe("These tasks have no LLM judge to give a credential");
});

test("a judge credential replaces another member's private judge, which only its owner could re-grade", async () => {
  const made = await fixture(true, (input) => {
    if (input.credentials) {
      input.credentials.judgeCredentialId = crypto.randomUUID();
      input.credentials.judgeSubscriptionUserId = 7;
    }
  });
  // Without a new judge the run's private judge is its owner's alone.
  expect((await regrade(made, {})).status).toBe(403);
  const judge = await create(made, 1, "openai");
  const reply = await regrade(made, { judgeCredentialId: judge.id });
  expect(reply.status).toBe(202);
  const credentials = reply.dispatched[0]?.credentials;
  expect(credentials?.judgeCredentialId).toBe(judge.id);
  expect(credentials?.judgeSubscriptionUserId).toBeUndefined();
  expect(await reserved(made)).toEqual(credentials);
});

test("an imported trial of a replaced task, with its credentials gone, is graded on the current task and counted", async () => {
  const made = await fixture();
  const { store, input, vault } = made;
  const [old] = input.tasks;
  if (!old) throw new Error("fixture has no task");
  const bundleKey = `${old.bundleKey}.v2`;
  await store.put(
    bundleKey,
    (await store.getByKey(old.bundleKey)) ?? Buffer.alloc(0),
    "application/gzip",
  );
  const current = { ...old, runId: "harbor:sha256:v2", bundleKey };
  // The saved connection and sandbox credential were deleted, so the run can't grade as it is.
  await vault.credentials.remove(1, input.credentials?.modelCredentialId ?? "");
  await vault.credentials.remove(1, input.credentials?.sandboxCredentialId ?? "");
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
  });
  const options = { env: {}, vault, gateway: testGateway(), taskEnvFactory: fake.factory };
  await expect(gradeTrial(store, input, 0, options)).rejects.toThrow("Credential unavailable");

  const sandbox = await create(made, 1, "e2b");
  const reply = await regrade(
    made,
    {
      currentTask: true,
      sandboxCredentialId: sandbox.id,
      judgeCredentialId: undefined,
    },
    { current: [current] },
  );
  expect(reply.status).toBe(202);
  expect(reply.body).toEqual({ id: input.id, trials: [0] });
  const swapped = reply.dispatched[0];
  expect(swapped?.tasks).toEqual([{ ...current, replaces: old.runId }]);
  expect(swapped?.credentials?.sandboxCredentialId).toBe(sandbox.id);
  expect(await reserved(made)).toEqual(swapped?.credentials);

  // The worker's grade matches the reservation, needs no model credential, and moves the trial.
  if (!swapped) throw new Error("not dispatched");
  await gradeTrial(store, swapped, 0, options);
  const run = await getEvaluation(store, input, input.id);
  const trial = run?.trials[0];
  expect(trial?.runId).toBe("harbor:sha256:v2");
  expect(trial?.rewards).toEqual({ reward: 1 });
  expect(trial?.importedOutput?.source).toBe("test");
  const results = summarizable(run ? [run] : [], [
    { runId: "harbor:sha256:v2", taskId: old.taskId },
  ]);
  expect([...results.values()].map((entry) => entry.results.size)).toEqual([1]);
  expect(summarizable(run ? [run] : [], [{ runId: old.runId, taskId: old.taskId }]).size).toBe(0);
});

test("a re-grade uses the task's limits as they are now, and only the tests reach its sites", async () => {
  // It ran when its repository gave every task's tests a site of its own.
  const made = await fixture(false, (input) => {
    input.gradingHosts = ["old.example.com"];
  });
  const limits = { testHosts: ["example.com"], memoryMb: 16_384, testMinutes: 50 };
  // Trials still going must match their batch, so it can't change under them.
  const early = await regrade(made, { trials: [0] }, { limits });
  expect(early.status).toBe(409);
  expect((await made.vault.batches.find(made.input.batchId ?? ""))?.inputs[0]).toEqual(made.input);
  await updateEvaluation(made.store, made.input, made.input.id, (run) => {
    run.finishedAt = new Date().toISOString();
  });

  const accepted = await regrade(made, { trials: [0] }, { limits });
  expect(accepted.status).toBe(202);
  const [input] = accepted.dispatched;
  expect(input?.tasks[0]?.limits).toEqual(limits);
  // The activity around the longer tests gets longer too.
  expect(input?.testMinutes).toBe(50);
  const batch = await made.vault.batches.find(made.input.batchId ?? "");
  expect(batch?.inputs[0]?.tasks[0]?.limits).toEqual(limits);
  // A re-grade that read the batch before the change can't write over it.
  if (!input) throw new Error("not dispatched");
  expect(await made.vault.batches.updateInput(batch?.id ?? "", made.input, made.input)).toBe(false);

  const fake = createFakeTaskEnv({ files: { "/logs/verifier/reward.txt": "1\n" } });
  await gradeTrial(made.store, input, 0, {
    env: {},
    vault: made.vault,
    taskEnvFactory: fake.factory,
  });
  const started = JSON.stringify(fake.starts);
  expect(started).toContain('"example.com"');
  expect(started).not.toContain("old.example.com");
  expect(started).toContain('"memoryMb":16384');

  // Clearing the edits takes them away again.
  const cleared = await regrade(made, { trials: [0] });
  expect(cleared.dispatched[0]?.tasks[0]?.limits).toEqual({});
});
