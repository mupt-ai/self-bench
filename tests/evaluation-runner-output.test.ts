import { expect, test } from "bun:test";
import { getEvaluation } from "../src/evaluation/store.js";
import { cyberBlocked } from "../src/evaluation/trials/output.js";
import { AgentTimeoutError } from "../src/harnesses/native/regrade-prepare.js";
import { VerifierTimeoutError } from "../src/harnesses/native/verifier.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { stubPiBootstrap } from "./support/stub-pi-bootstrap.js";

stubPiBootstrap();

const gatewayFor = (
  input: { id: string; modelName: string },
  usage: { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number },
  cost?: { costUsd: number; complete: boolean },
) =>
  testGateway(cost ? { [`${input.id}/0`]: cost } : {}, {
    [`${input.id}/0`]: [{ model: input.modelName, ...usage }],
  });

test("token usage and model verification come from the gateway ledger even when stored artifacts are cut", async () => {
  const { store, input, vault } = await runnerFixture();
  const step = { source: "agent", model_name: "test-model", message: "x".repeat(1024 * 1024) };
  const fake = createFakeTaskEnv({
    files: {
      "/logs/agent/trajectory.json": JSON.stringify({ steps: [step] }),
      "/logs/verifier/reward.txt": "1\n",
    },
  });
  const gateway = gatewayFor(
    input,
    { calls: 1, input: 800, output: 100, cacheRead: 200, cacheWrite: 0 },
    { costUsd: 0.12, complete: true },
  );
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
    pollMs: 5,
    progressMs: 0,
  });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.trials[0]).toMatchObject({
    modelVerified: true,
    apiCostUsd: 0.12,
    costSource: "gateway",
    tokenUsage: { input: 800, output: 100, cacheRead: 200, cacheWrite: 0 },
  });
});

test("a Pi run that ends on a model error fails, though the verifier scored its unfinished work", async () => {
  const { store, input, vault } = await runnerFixture(undefined, (input) => {
    input.harnesses = ["pi"];
  });
  const reply = (stopReason: string, errorMessage?: string) =>
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openai",
        model: "test-model",
        stopReason,
        errorMessage,
      },
    });
  const credits = "402: This request would exceed your available credits";
  const fake = createFakeTaskEnv({
    files: {
      "/logs/agent/pi.txt": `${reply("toolUse")}\n${reply("error", credits)}\n`,
      "/logs/verifier/reward.txt": "0\n",
    },
  });
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    pollMs: 5,
    progressMs: 0,
  });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.status).toBe("failed");
  expect(trial?.error).toBe(
    "Pi stopped on a model error: 402: This request would exceed your available credits",
  );
});

test("an agent stopped at its time limit completes on verifier scores, or fails without any", async () => {
  const reply = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "openai",
      model: "test-model",
      stopReason: "toolUse",
      usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 },
    },
  });
  const trialFor = async (rewardText?: string) => {
    const { store, input, vault } = await runnerFixture(undefined, (input) => {
      input.harnesses = ["pi"];
    });
    const fake = createFakeTaskEnv({
      files: {
        "/logs/agent/pi.txt": `${reply}\n${reply}\n{"type":"turn_end","message":{"role":"assi`,
        ...(rewardText !== undefined ? { "/logs/verifier/reward.txt": rewardText } : {}),
      },
      onExec: (cmd) => {
        if (cmd.includes("pi --print")) {
          throw new AgentTimeoutError("Agent execution timed out after 2400.0 seconds");
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const gateway = gatewayFor(input, {
      calls: 2,
      input: 200,
      output: 20,
      cacheRead: 100,
      cacheWrite: 0,
    });
    await runEvaluation(store, input, {
      env: {},
      vault,
      taskEnvFactory: fake.factory,
      gateway,
      pollMs: 5,
      progressMs: 0,
    });
    return (await getEvaluation(store, input, input.id))?.trials[0];
  };

  expect(await trialFor("1\n")).toMatchObject({
    status: "completed",
    agentTimedOut: true,
    rewards: { reward: 1 },
    modelVerified: true,
    tokenUsage: { input: 200, output: 20, cacheRead: 100, cacheWrite: 0 },
  });
  const unscored = await trialFor(undefined);
  expect(unscored?.status).toBe("failed");
  expect(unscored?.error).toContain("timed out");
  expect(unscored?.agentTimedOut).toBeUndefined();
});

test("tests that run past their time limit fail the trial instead of erroring it", async () => {
  const { store, input, vault } = await runnerFixture(undefined, (input) => {
    input.harnesses = ["pi"];
  });
  const fake = createFakeTaskEnv({
    files: {
      "/logs/agent/pi.txt": `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai",
          model: "test-model",
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
        },
      })}\n`,
    },
    onExec: (cmd) => {
      if (cmd.includes("/tests/test.sh")) {
        throw new VerifierTimeoutError("Verifier execution timed out after 1800.0 seconds");
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const gateway = gatewayFor(input, {
    calls: 1,
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
  });
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    gateway,
    pollMs: 5,
    progressMs: 0,
  });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial).toMatchObject({
    status: "completed",
    verifierTimedOut: true,
    rewards: { reward: 0 },
    modelVerified: true,
  });
  expect(trial?.error).toBeUndefined();
});

const piError = (errorMessage: string) =>
  `${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "openai",
      model: "test-model",
      stopReason: "error",
      errorMessage,
    },
  })}\n`;

test("a provider's cyber block scores the trial 0, counted apart from its other failures", async () => {
  const block = "Cyber safeguards flagged this message. Rephrase the request.";
  const piBlocked = await runHarnessTrial("pi", {
    files: { "/logs/agent/pi.txt": piError(block) },
  });
  expect(piBlocked).toMatchObject({
    status: "completed",
    rewards: { reward: 0 },
    cyberBlocked: true,
  });
  expect(piBlocked?.error).toBe(`Pi stopped on a model error: ${block}`);

  const codexBlocked = await runHarnessTrial("codex", {
    failAgent: "Codex error: This content was flagged for possible cybersecurity risk. Learn more.",
  });
  expect(codexBlocked).toMatchObject({
    status: "completed",
    rewards: { reward: 0 },
    cyberBlocked: true,
  });
});

test("other failures stay failed and unscored, even when the model or sandbox is at fault", async () => {
  const rateLimited = await runHarnessTrial("pi", {
    files: { "/logs/agent/pi.txt": piError("429 Too Many Requests: rate limit exceeded") },
  });
  const imageFailed = await runHarnessTrial("codex", {
    failStart: "E2B image build failed: out of memory",
  });
  for (const trial of [rateLimited, imageFailed]) {
    expect(trial).toMatchObject({ status: "failed", rewards: {} });
    expect(trial?.cyberBlocked).toBeUndefined();
  }
});

test("an ordinary wrong answer is still a completed failure, not a blocked one", async () => {
  const wrong = await runHarnessTrial("pi", {
    files: { "/logs/verifier/reward.txt": "0\n" },
  });
  expect(wrong).toMatchObject({ status: "completed", rewards: { reward: 0 } });
  expect(wrong?.cyberBlocked).toBeUndefined();
  expect(wrong?.error).toBeUndefined();
});

test("only the provider's cyber classifier messages count as blocks", () => {
  expect(cyberBlocked("Pi stopped on a model error: Cyber safeguards flagged this message.")).toBe(
    true,
  );
  expect(cyberBlocked("Codex error: flagged for possible cybersecurity risk")).toBe(true);
  expect(cyberBlocked("Cyber safeguards are enabled for this workspace")).toBe(false);
  expect(cyberBlocked("API Error: 502 Bad Gateway")).toBe(false);
});

async function runHarnessTrial(
  harness: "pi" | "codex",
  scenario: {
    files?: Record<string, string>;
    failAgent?: string;
    failStart?: string;
  },
) {
  const { store, input, vault } = await runnerFixture(undefined, (input) => {
    input.harnesses = [harness];
  });
  const fake = createFakeTaskEnv({
    ...(scenario.files ? { files: scenario.files } : {}),
    ...(scenario.failStart
      ? {
          onStart: () => {
            throw new Error(scenario.failStart);
          },
        }
      : {}),
    ...(scenario.failAgent
      ? {
          onExec: (cmd) => {
            if (cmd.includes("codex exec") || cmd.includes("pi --print")) {
              return { stdout: "", stderr: scenario.failAgent!, exitCode: 1 };
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        }
      : {}),
  });
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
    pollMs: 5,
    progressMs: 0,
  });
  return (await getEvaluation(store, input, input.id))?.trials[0];
}
