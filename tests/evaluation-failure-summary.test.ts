import { afterEach, expect, test } from "bun:test";
import { getEvaluation } from "../src/evaluation/store.js";
import { explainTrialFailure } from "../src/evaluation/summaries/failure-summary.js";
import type { EvaluationInput, EvaluationTrial } from "../src/evaluation/types.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { completion, type ModelRequest, modelReplies } from "./support/model-replies.js";

const PLATFORM_KEY = "sk-or-platform-key-never-publish";
const MANAGED = {
  PATH: "/usr/bin:/bin",
  SELFBENCH_MANAGED_OFFERING: "true",
  SELFBENCH_MANAGED_OPENROUTER_API_KEY: PLATFORM_KEY,
  DATABASE_URL: "postgres://worker:db-password@db/selfbench",
};
const TASK_FILES = {
  "instruction.md": "Order the chunks by path.\n",
  "tests/test.patch": "+test('chunks are ordered by path', ...)\n",
  "solution/gold.patch": "+chunks.sort(byPath)\n",
};

let models: ReturnType<typeof modelReplies> | undefined;
afterEach(() => {
  models?.restore();
  models = undefined;
});

/** The gateway key the last trial's Harbor was given. */
let trialKey = "";

interface ModelCall extends ModelRequest {
  /** What it was asked: the material, then the question. */
  material: string;
  /** The trial as saved when the model was asked. */
  saved?: EvaluationTrial;
}

/** Harbor scoring `reward`, then the model answering with `reply` when it is asked. */
async function evaluate(
  env: NodeJS.ProcessEnv,
  reward: number,
  reply: () => Response = () => completion(""),
  explainFailures = true,
  benchmarkId?: number,
) {
  const consent = (input: EvaluationInput) => {
    if (explainFailures) input.explainFailures = true;
    if (benchmarkId !== undefined) {
      delete input.repoId;
      input.benchmarkId = benchmarkId;
    }
  };
  const { store, input, vault } = await runnerFixture(undefined, consent, TASK_FILES);
  const calls: ModelCall[] = [];
  models?.restore();
  models = modelReplies(async (request) => {
    const saved = (await getEvaluation(store, input, input.id))?.trials[0];
    calls.push({
      ...request,
      material: request.body.messages.at(-1)?.content ?? "",
      ...(saved ? { saved } : {}),
    });
    return reply();
  });
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      trialKey = opts.env.OPENAI_API_KEY ?? "";
      files.set(
        "/logs/verifier/test-stdout.txt",
        Buffer.from(`FAIL chunks are ordered by path: expected [a, b], got [b, a]\n${trialKey}\n`),
      );
      files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from("+chunks.reverse()\n"));
      files.set("/logs/agent/trajectory.json", Buffer.from(JSON.stringify(TRAJECTORY)));
      files.set("/logs/verifier/reward.txt", Buffer.from(`${reward}\n`));
    },
  });
  await runEvaluation(store, input, {
    env,
    vault,
    taskEnvFactory: fake.factory,
    pollMs: 5,
    progressMs: 0,
  });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  return { trial, calls, store, input };
}

/** The solver's transcript: one edit, the only trace of its changes once Harbor's run is gone. */
const TRAJECTORY = {
  steps: [
    {
      step_id: 1,
      source: "agent",
      message: "Reversing the chunks.",
      tool_calls: [
        {
          tool_call_id: "edit-1",
          function_name: "edit",
          arguments: { path: "chunks.ts", replace: "chunks.reverse()" },
        },
      ],
      observation: { results: [{ source_call_id: "edit-1", content: "Edited chunks.ts" }] },
    },
  ],
};

const LUNA = () =>
  completion(`The agent reversed the chunks instead of sorting them by path. ${PLATFORM_KEY}\n`);

test("a trial that fails its tests is explained by GPT-6 Luna on the platform key", async () => {
  const { trial, calls } = await evaluate(MANAGED, 0, LUNA);
  expect(trial?.status).toBe("completed");
  expect(trial?.failureSummary).toEqual({
    text: "The agent reversed the chunks instead of sorting them by path. …",
    model: "gpt-6-luna",
  });
  const [call] = calls;
  if (!call) throw new Error("The model was not asked");
  // The scored result is saved before the model is asked, so a lost worker never loses it.
  expect(call.saved).toMatchObject({ status: "completed", rewards: { reward: 0 } });
  expect(call.saved?.finishedAt).toBeString();
  expect(call.url).toStartWith("https://openrouter.ai/");
  expect(call.authorization).toBe(`Bearer ${PLATFORM_KEY}`);
  expect(call.body).toMatchObject({
    model: "openai/gpt-6-luna",
    reasoning: { effort: "high" },
  });
  expect(call.body.tools).toBeUndefined();
  for (const evidence of [
    "Order the chunks by path.",
    "expected [a, b], got [b, a]",
    "chunks are ordered by path",
    "+chunks.reverse()",
    "+chunks.sort(byPath)",
  ])
    expect(call.material).toContain(evidence);
  expect(trialKey).toStartWith("sbk_");
  expect(call.material).not.toContain(trialKey);
  expect(call.material).toContain("[redacted]");
});

test("a benchmark's failed trial is explained and kept under the benchmark's evaluations", async () => {
  const { trial, calls, store, input } = await evaluate(MANAGED, 0, LUNA, true, 3);
  expect(trial?.failureSummary?.text).toStartWith("The agent reversed the chunks");
  expect(calls[0]?.material).toContain("+chunks.reverse()");
  expect(await store.stat(`evaluations/benchmarks/3/${input.id}/failures/0.md`)).toBeDefined();
});

test("a summary never holds up or changes a trial's result", async () => {
  const cases = [
    { name: "a passing trial", env: MANAGED, reward: 1, runs: 0 },
    { name: "no platform key", env: { PATH: MANAGED.PATH }, reward: 0, runs: 0 },
    // A private repository on the organization's own key never sends its code to SelfBench's.
    { name: "a private repository", env: MANAGED, reward: 0, runs: 0, explain: false },
    {
      name: "a malformed offering switch",
      env: { ...MANAGED, SELFBENCH_MANAGED_OFFERING: "TRUE" },
      reward: 0,
      runs: 0,
    },
    {
      name: "a refused key",
      env: MANAGED,
      reward: 0,
      runs: 1,
      reply: () => Response.json({ error: { message: "unauthorized" } }, { status: 401 }),
    },
  ];
  for (const entry of cases) {
    const { trial, calls } = await evaluate(entry.env, entry.reward, entry.reply, entry.explain);
    expect({ name: entry.name, runs: calls.length, status: trial?.status }).toEqual({
      name: entry.name,
      runs: entry.runs,
      status: "completed",
    });
    expect(trial?.rewards.reward).toBe(entry.reward);
    expect(trial?.failureSummary).toBeUndefined();
  }
});

test("BYOK explanations resolve the selected key in the worker, redact it, and never fall back", async () => {
  const { calls, store, input } = await evaluate(MANAGED, 0, LUNA, false);
  const vault = { ...memoryVault(), scopeOrg: async () => 7 };
  const key = "byok-sensitive-provider-secret";
  const credential = await vault.credentials.create(
    7,
    { name: "My Key", kind: "openrouter", auth: "api-key", value: key },
    {},
  );
  const request = {
    repoId: Number(input.repoId),
    id: input.id,
    index: 0,
    bundleKey: input.tasks[0]?.bundleKey ?? "",
    explanation: { orgId: 7, credentialId: credential.id, model: "gpt-6-sol" },
  };
  const options = {
    vault,
    env: { ...MANAGED, SELFBENCH_MANAGED_OFFERING: "false" },
    redact: (text: string) => text,
  };
  await expect(
    explainTrialFailure(
      store,
      { ...request, explanation: { ...request.explanation, orgId: 9 } },
      options,
    ),
  ).rejects.toThrow("repository");
  await expect(
    explainTrialFailure(
      store,
      { ...request, explanation: { ...request.explanation, credentialId: crypto.randomUUID() } },
      options,
    ),
  ).rejects.toThrow("API key");
  models?.restore();
  models = modelReplies(() => completion(`It reversed the chunks. ${key}`));
  await explainTrialFailure(store, request, options);
  expect(models.requests.map((sent) => sent.authorization)).toEqual([`Bearer ${key}`]);
  expect(models.requests[0]?.body.model).toBe("openai/gpt-6-sol");
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.failureSummary).toEqual({
    text: "It reversed the chunks. …",
    model: "gpt-6-sol",
  });
  expect(calls).toHaveLength(0);
});

test("Explain Failure explains a trial that kept no material from what its evaluation stored", async () => {
  // Run without consent, as every trial before this feature did: nothing kept, no model asked.
  const { calls, store, input } = await evaluate(MANAGED, 0, LUNA, false);
  expect(calls).toHaveLength(0);
  const request = { repoId: Number(input.repoId), id: input.id, index: 0 };
  const bundleKey = input.tasks[0]?.bundleKey ?? "";
  const redact = (text: string) => text.split(PLATFORM_KEY).join("[redacted]");
  await explainTrialFailure(store, { ...request, bundleKey }, { env: MANAGED, redact });
  const [call] = calls;
  if (!call) throw new Error("The model was not asked");
  for (const evidence of [
    "Order the chunks by path.",
    "expected [a, b], got [b, a]",
    "chunks are ordered by path",
    "+chunks.sort(byPath)",
    "chunks.reverse()",
  ])
    expect(call.material).toContain(evidence);
  // The diff only Harbor's run held is not claimed to be empty.
  expect(call.material).not.toContain("changed no files");
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.failureSummary?.text).toStartWith("The agent reversed the chunks");
  // Asked again, an explained trial is left as it is.
  await explainTrialFailure(store, { ...request, bundleKey }, { env: MANAGED, redact });
  expect(calls).toHaveLength(1);
});
