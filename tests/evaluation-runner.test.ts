import { expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import type { TrialActivity } from "../src/contracts/trial-activity.js";
import { credentialExecution } from "../src/evaluation/execution.js";
import { evaluationPrefix, getEvaluation, listEvaluations } from "../src/evaluation/store.js";
import {
  assertEvaluationBundleSize,
  MAX_EVALUATION_BUNDLE_BYTES,
} from "../src/evaluation/task-bundle.js";
import { collectOutput, completeLines, redactOutput } from "../src/evaluation/trials/output.js";
import { piSteps, trajectorySteps } from "../src/evaluation/trials/transcript.js";
import { readTrialKey } from "../src/gateway/trial-key.js";
import { testModelSecret } from "./support/evaluation-fixture.js";
import { TEST_GATEWAY_API, testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

test("PostHog-sized bundles pass the compressed size guard, but oversized bundles do not", () => {
  expect(() => assertEvaluationBundleSize(373_934_442)).not.toThrow();
  expect(() => assertEvaluationBundleSize(MAX_EVALUATION_BUNDLE_BYTES + 1)).toThrow(
    "Task bundle exceeds 512 MiB",
  );
});
const trajectory = {
  steps: [
    {
      step_id: 1,
      source: "agent",
      message: "Fixed the parser",
      tool_calls: [
        { tool_call_id: "call-1", function_name: "exec", arguments: { command: "bun test" } },
      ],
      observation: { results: [{ source_call_id: "call-1", content: "2 tests passed" }] },
    },
  ],
};
test("saved credentials reach the solver; host auth and the vault's API key never do", async () => {
  const { input, vault } = await runnerFixture();
  const { child, route } = await credentialExecution(
    input,
    "/temporary-home",
    {
      PATH: "/bin",
      HOME: "/real-home",
      GITHUB_TOKEN: "github",
      DATABASE_URL: "postgres-secret",
      ANTHROPIC_API_KEY: "other-provider",
      E2B_API_KEY: "e2b",
      VERCEL_TOKEN: "vercel",
      MODAL_TOKEN_SECRET: "modal",
    },
    vault,
    "codex",
  );
  expect(route).toBe("gateway");
  expect(child).toEqual({
    PATH: "/bin",
    HOME: "/temporary-home",
    TMPDIR: "/temporary-home",
    LANG: "C.UTF-8",
    PYTHONUNBUFFERED: "1",
    E2B_API_KEY: "sandbox-secret",
  });
  expect(JSON.stringify(child)).not.toContain(testModelSecret);
  await expect(
    credentialExecution({ ...input, sandbox: "modal" }, "/tmp", {}, vault),
  ).rejects.toThrow("reserved batch");
  const foreign = { runId: "run-one", taskId: "not-reserved", bundleKey: "tasks/other.tar.gz" };
  await expect(
    credentialExecution({ ...input, tasks: [foreign] }, "/tmp", {}, vault),
  ).rejects.toThrow("reserved batch");
});
test("native runner persists live output, structured tool results and final scores without secrets", async () => {
  const { store, input, vault } = await runnerFixture();
  let calls = 0;
  let sawLive = false;
  let solving: TrialActivity | undefined;
  let grading: TrialActivity | undefined;
  const waitForActivity = async (phase: string, actions: number, checkpoint?: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const trial = (await getEvaluation(store, input, input.id))?.trials[0];
      if (
        trial?.status === "running" &&
        trial.activity?.phase === phase &&
        trial.activity.actions.length === actions &&
        (!checkpoint || trial.log.includes(checkpoint))
      )
        return trial.activity;
      await Bun.sleep(5);
    }
  };
  let leaked = "";
  const fake = createFakeTaskEnv({
    onStart: async (opts, files) => {
      calls += 1;
      leaked = opts.env.OPENAI_API_KEY ?? "";
      expect(leaked).toStartWith("sbk_");
      expect(JSON.stringify(opts.env)).not.toContain(testModelSecret);
      opts.onLog?.(`Starting ${leaked}`);
      opts.onLog?.(`Running tests ${leaked}`);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const snapshot = await getEvaluation(store, input, input.id);
        if (snapshot?.trials[0]?.log.includes("Running tests")) {
          sawLive = true;
          expect(JSON.stringify(snapshot)).not.toContain(leaked);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      files.set("/logs/agent/codex.txt", Buffer.from('{"type":"item.completed"}\n'));
      files.set("/logs/agent/trajectory.json", Buffer.from(JSON.stringify(trajectory)));
      files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
    onExec: async (command, options) => {
      if (command.includes("codex exec")) {
        const write = (chunk: string) => options.onOutput?.("stdout", chunk);
        write('{"type":"item.started","item":{"id":"command-0",');
        write('"type":"command_execution","command":"sensitive command"}}\n');
        write("Codex checkpoint after action\n");
        solving = await waitForActivity("solving", 1, "Codex checkpoint after action");
        write(`${"a".repeat(33_000)}\n`);
        for (let id = 0; id < 24; id++) {
          write(
            `${JSON.stringify({ type: "item.completed", item: { id: `edit-${id}`, type: "file_change" } })}\n`,
          );
        }
        write(
          '{"type":"item.completed","item":{"id":"thought","type":"reasoning","text":"private"}}\n',
        );
      }
      if (command.includes("/tests/test.sh")) grading = await waitForActivity("grading", 24);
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
  const run = await getEvaluation(store, input, input.id);
  expect(sawLive).toBe(true);
  expect(solving).toEqual({ phase: "solving", actions: ["command"] });
  expect(grading).toEqual({ phase: "grading", actions: Array(24).fill("edit") });
  expect(run?.status).toBe("completed");
  expect(run?.trials[0]?.rewards).toEqual({ reward: 1 });
  expect(run?.trials[0]?.steps[0]?.tools[0]?.output).toBe("2 tests passed");
  expect(run?.trials[0]?.artifacts.some((name) => name.endsWith("config.json"))).toBe(false);
  for (const artifact of await store.list(evaluationPrefix(input, input.id).slice(0, -1)))
    expect(Buffer.from((await store.getByKey(artifact.key)) ?? []).toString()).not.toContain(
      leaked,
    );
  expect((await listEvaluations(store, input))[0]?.status).toBe("completed");
  await expect(
    runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory }),
  ).rejects.toThrow("refusing to repeat");
  expect(calls).toBe(1);
});
test("setup failures a retry cannot fix fail the trial at once, before a model command", async () => {
  for (const [scenario, error] of [
    ["credential", "Credential unavailable"],
    ["bundle", "Task bundle is missing"],
  ] as const) {
    const { root, store, input, vault } = await runnerFixture();
    if (scenario === "credential")
      await vault.credentials.remove(1, input.credentials?.modelCredentialId ?? "");
    if (scenario === "bundle") await rm(join(root, "artifacts", input.tasks[0]?.bundleKey ?? ""));
    const fake = createFakeTaskEnv();
    await runEvaluation(store, input, {
      env: {},
      vault,
      retry: true,
      taskEnvFactory: fake.factory,
    });
    const run = await getEvaluation(store, input, input.id);
    expect(run?.status).toBe("failed");
    expect(run?.trials[0]?.error).toContain(error);
    expect(fake.starts).toHaveLength(0);
  }
});
test("missing verifier results are failures, never invented zero scores", async () => {
  const { store, input, vault } = await runnerFixture();
  const fake = createFakeTaskEnv();
  await runEvaluation(store, input, {
    env: {},
    vault,
    retry: true,
    taskEnvFactory: fake.factory,
  });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("failed");
  expect(run?.trials[0]?.error).toContain("No reward file found");
  expect(run?.trials[0]?.rewards).toEqual({});
});
test("a bundle that asks for host credentials fails its trial before the sandbox starts", async () => {
  const { store, input, vault } = await runnerFixture(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises host interpolation refusal.
    '[verifier.env]\nKEY = "${OPENAI_API_KEY}"\n',
  );
  const fake = createFakeTaskEnv();
  await runEvaluation(store, input, {
    env: {},
    vault,
    taskEnvFactory: fake.factory,
  });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.trials[0]?.status).toBe("failed");
  expect(run?.trials[0]?.error).toContain("task.toml sets verifier.env");
  expect(fake.starts).toHaveLength(0);
});
test("output collector excludes symlinks, credential files and arbitrary artifacts", async () => {
  const { root } = await runnerFixture();
  const logs = join(root, "logs");
  await mkdir(logs);
  await writeFile(join(root, "secret.txt"), "private");
  await symlink(join(root, "secret.txt"), join(logs, "codex.txt"));
  await writeFile(join(logs, "auth.json"), "private");
  await symlink(root, join(logs, "nested"));
  expect((await collectOutput(logs)).size).toBe(0);
});
test("ATIF and Pi tool calls retain the matching tool output", () => {
  expect(trajectorySteps(trajectory)[0]?.tools[0]).toMatchObject({
    id: "call-1",
    output: "2 tests passed",
  });
  const events = [
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Testing" },
          { type: "toolCall", id: "first", name: "bash", arguments: { command: "test" } },
        ],
      },
    },
    {
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "first",
        toolName: "bash",
        content: [{ type: "text", text: "Passed" }],
      },
    },
  ];
  expect(
    piSteps(events.map((event) => JSON.stringify(event)).join("\n"))[0]?.tools[0]?.output,
  ).toBe("Passed");
  expect(completeLines("safe\npartial-secret")).toBe("safe\n");
  expect(redactOutput("Bearer abcd xyz-secret", ["xyz-secret"])).toBe(
    "Bearer [redacted] [redacted]",
  );
});
test("a gateway trial's cost is what the gateway recorded for its calls", async () => {
  const { store, input, vault } = await runnerFixture();
  input.maxTrialCostUsd = 1.5;
  input.maxRunCostUsd = 10;
  input.batchId = crypto.randomUUID();
  await vault.batches.insert({
    id: input.batchId,
    orgId: 1,
    scope: scopeOf(input),
    createdAt: input.createdAt,
    signature: "spend-cap",
    inputs: [input],
  });
  let keyClaims: ReturnType<typeof readTrialKey>;
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      keyClaims = readTrialKey(opts.env.OPENAI_API_KEY ?? "", TEST_GATEWAY_API.secret);
      files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
  });
  const gateway = testGateway({ [`${input.id}/0`]: { costUsd: 0.42, complete: true } });
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory, gateway });
  expect(keyClaims?.tags).toEqual({ run: input.id, trial: `${input.id}/0`, harness: "codex" });
  expect(keyClaims?.spendCap).toEqual({ trialUsd: 1.5, runUsd: 10 });
  expect((await getEvaluation(store, input, input.id))?.trials[0]).toMatchObject({
    status: "completed",
    apiCostUsd: 0.42,
    billedCostUsd: 0.42,
    costSource: "gateway",
  });
});
