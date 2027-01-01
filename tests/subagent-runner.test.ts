import { expect, test } from "bun:test";
import { getEvaluation } from "../src/evaluation/store.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { readTrialKey } from "../src/gateway/trial-key.js";
import { TEST_GATEWAY_API, testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

const DEEPSEEK = "openrouter/deepseek/deepseek-v4-pro-0813";
const subagent = {
  catalogId: "deepseek-v4-pro-0813",
  model: DEEPSEEK,
  label: "DeepSeek V4 Pro",
  credentialId: "managed-model",
  thinking: "high",
} as const;
const mixed = (input: EvaluationInput) => {
  input.subagent = subagent;
};

function fakeCodexEnv() {
  return createFakeTaskEnv({
    files: {
      "/logs/agent/trajectory.json": JSON.stringify({
        agent: { model_name: "dari/model/openai/test-model" },
        steps: [
          {
            step_id: 1,
            source: "agent",
            message: "Delegated the parser fix",
            model_name: "dari/model/openai/test-model",
            metrics: { prompt_tokens: 900, completion_tokens: 90, cached_tokens: 0, cost_usd: 99 },
          },
        ],
        final_metrics: { extra: { total_cache_write_input_tokens: 0 } },
      }),
      "/logs/verifier/reward.txt": "1\n",
    },
  });
}

const deepseek = { model: DEEPSEEK, calls: 2, input: 40, output: 10, cacheRead: 0, cacheWrite: 0 };
const calls = [
  { model: "openai/test-model", calls: 3, input: 100, output: 20, cacheRead: 50, cacheWrite: 5 },
  deepseek,
];

test("a trial with a subagent model is measured by the gateway's records of both models", async () => {
  const { store, input, vault } = await runnerFixture(undefined, mixed);
  const fake = fakeCodexEnv();
  const tag = `${input.id}/0`;
  const gateway = testGateway({ [tag]: { costUsd: 1.75, complete: true } }, { [tag]: calls });
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
  expect(
    readTrialKey(fake.starts[0]?.options.env.OPENAI_API_KEY ?? "", TEST_GATEWAY_API.secret),
  ).toMatchObject({
    model: "openai/test-model",
    subagent: { model: DEEPSEEK, credentialId: "managed-model", thinking: "high" },
  });
  const configToml = fake.starts[0]?.writes
    .get("/var/tmp/codex-home/config.toml")
    ?.toString("utf8");
  expect(configToml).toContain(`dari/model/${DEEPSEEK}`);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial).toMatchObject({
    status: "completed",
    apiCostUsd: 1.75,
    billedCostUsd: 1.75,
    costSource: "gateway",
    modelVerified: true,
    tokenUsage: { input: 140, output: 30, cacheRead: 50, cacheWrite: 5 },
    subagentCalls: 2,
  });
  expect(trial?.steps.map((step) => step.text)).toEqual(["Delegated the parser fix"]);
});

test("a trial with a subagent model has no cost when the gateway could not price a call", async () => {
  const { store, input, vault } = await runnerFixture(undefined, mixed);
  const fake = fakeCodexEnv();
  const tag = `${input.id}/0`;
  const gateway = testGateway({ [tag]: { costUsd: 1.2, complete: false } }, { [tag]: calls });
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial).toMatchObject({ status: "completed", modelVerified: true, subagentCalls: 2 });
  expect(trial).not.toHaveProperty("apiCostUsd");
  expect(trial).not.toHaveProperty("billedCostUsd");
  expect(trial).not.toHaveProperty("costSource");
});

test("a trial whose agent never delegated says so, and one the gateway never saw is unverified", async () => {
  const own = calls.slice(0, 1);
  for (const [recorded, expected] of [
    [own, { modelVerified: true, subagentCalls: 0 }],
    [calls.slice(1), { modelVerified: false, subagentCalls: 2 }],
    [[...calls, { ...deepseek, model: "openrouter/other/model" }], { modelVerified: false }],
  ] as const) {
    const { store, input, vault } = await runnerFixture(undefined, mixed);
    const fake = fakeCodexEnv();
    const tag = `${input.id}/0`;
    const gateway = testGateway(
      { [tag]: { costUsd: 1, complete: true } },
      { [tag]: [...recorded] },
    );
    await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
    expect((await getEvaluation(store, input, input.id))?.trials[0]).toMatchObject(expected);
  }
  const { store, input, vault } = await runnerFixture(undefined, mixed);
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fakeCodexEnv().factory,
    gateway: testGateway(),
  });
  const unseen = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(unseen?.status).toBe("completed");
  for (const field of ["modelVerified", "tokenUsage", "apiCostUsd", "subagentCalls"])
    expect(unseen).not.toHaveProperty(field);
});

test("a trial is refused before its solver starts when its subagent model cannot be served", async () => {
  const refused = async (change: (input: EvaluationInput) => void) => {
    const { store, input, vault } = await runnerFixture(undefined, (input) => {
      mixed(input);
      change(input);
    });
    const fake = createFakeTaskEnv();
    await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
    expect(fake.starts).toHaveLength(0);
    return (await getEvaluation(store, input, input.id))?.trials[0];
  };
  expect(
    await refused((input) => {
      input.subagent = { ...subagent, credentialId: crypto.randomUUID() };
    }),
  ).toMatchObject({ status: "failed", error: "Subagent model credential unavailable" });
  expect(
    await refused((input) => {
      input.harnesses = ["pi"];
    }),
  ).toMatchObject({ status: "failed", error: expect.stringContaining("Pi takes no subagent") });
});
