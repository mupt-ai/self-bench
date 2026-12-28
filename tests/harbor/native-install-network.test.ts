import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAndPinAgentContract } from "../../src/evaluation/agent-contract.js";
import { installAgent } from "../../src/harnesses/native/agent-setup.js";
import { runNativeTrial } from "../../src/harnesses/native/trial-runner.js";
import { createFakeTaskEnv, type FakeTaskEnvBehavior } from "../support/fake-task-env.js";

const PUBLIC = { mode: "public" } as const;
const AGENT_NETWORK = { mode: "allowlist", allowedHosts: ["gw.selfbench.dev"] } as const;
const FAILED = { stdout: "", stderr: "tls error", exitCode: 1 };

/**
 * Every agent that downloads itself inside the sandbox: [agent, its install, its run]. Codex installs
 * even where the task image puts npm in offline mode.
 */
const INSTALLING: ReadonlyArray<readonly [string, string, string]> = [
  ["pi", "npm install -g --no-offline '@earendil-works/pi-coding-agent@latest'", "pi --print"],
  [
    "harbor_gateway:GatewayPi",
    "npm install -g --no-offline '@earendil-works/pi-coding-agent@latest'",
    "pi --print",
  ],
  [
    "harbor_agents:DariPi",
    "npm install -g --no-offline '@earendil-works/pi-coding-agent@latest'",
    "pi --print",
  ],
  ["codex", "npm install -g --no-offline", "codex exec"],
  ["harbor_gateway:GatewayCodex", "npm install -g --no-offline", "codex exec"],
  ["claude-code", "downloads.claude.ai", "claude --verbose"],
  ["harbor_gateway:SelfBenchClaudeCode", "downloads.claude.ai", "claude --verbose"],
  ["muse-code", "dev.meta.ai", "muse exec"],
  ["harbor_muse:SelfBenchMuseCode", "dev.meta.ai", "muse exec"],
  ["mini-swe-agent", "astral.sh", "mini-swe-agent.trajectory.json"],
  ["harbor_agents:ContractAgent", "example.com/install.sh", "my-coder --model"],
];

interface TaskOverrides {
  readonly timeoutSec?: number;
  readonly environment?: string;
  readonly metadata?: string;
}

async function runTrial(agent: string, behavior?: FakeTaskEnvBehavior, task?: TaskOverrides) {
  const root = await mkdtemp(join(tmpdir(), "sb-install-network-"));
  try {
    return await runTrialIn(root, agent, behavior, task);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runTrialIn(
  root: string,
  agent: string,
  behavior: FakeTaskEnvBehavior = {},
  task: TaskOverrides = {},
) {
  const taskPath = join(root, "task");
  await Bun.write(
    join(taskPath, "task.toml"),
    `version = "1.0"
${task.metadata ?? ""}
[agent]
timeout_sec = ${task.timeoutSec ?? 60}
network_mode = "allowlist"
allowed_hosts = []
[verifier]
network_mode = "no-network"
[[verifier.collect]]
command = "collect-artifacts"
[environment]
${task.environment ?? 'network_mode = "public"'}
`,
  );
  await Bun.write(join(taskPath, "instruction.md"), "Fix it.\n");
  await Bun.write(join(taskPath, "environment", "Dockerfile"), "FROM ubuntu:24.04\n");
  await Bun.write(join(taskPath, "tests", "test.sh"), "#!/bin/bash\n");
  await Bun.write(join(taskPath, "solution", "solve.sh"), "#!/bin/bash\n");
  const contractPath = join(root, "contract.json");
  await Bun.write(
    contractPath,
    JSON.stringify(
      parseAndPinAgentContract(`version: 1
name: my-coder
label: My Coder
protocol: anthropic-messages
install_cmd: curl -fsSL https://example.com/install.sh | sh
run_cmd: my-coder --model "$MODEL"
`),
    ),
  );
  const fake = createFakeTaskEnv({
    files: { "/logs/verifier/reward.json": '{"reward":1}' },
    ...behavior,
  });
  const { result } = await runNativeTrial({
    taskPath,
    jobsPath: join(root, "jobs"),
    jobName: "solver",
    environment: "e2b",
    agent,
    model: "openai/test",
    agentArguments: [
      "--agent-kwarg",
      `contract_path="${contractPath}"`,
      "--agent-kwarg",
      "model_api=openai-completions",
    ],
    extraAllowedHosts: ["gw.selfbench.dev"],
    env: {
      OPENAI_API_KEY: "k",
      OPENAI_BASE_URL: "https://gw.selfbench.dev/v1",
      ANTHROPIC_API_KEY: "k",
      ANTHROPIC_BASE_URL: "https://gw.selfbench.dev/anthropic",
      META_API_KEY: "k",
    },
    taskEnvFactory: fake.factory,
  });
  const sandbox = fake.starts[0];
  if (!sandbox) throw new Error("No sandbox started");
  const ran = (text: string) => sandbox.execs.filter((exec) => exec.command.includes(text));
  return { result, sandbox, ran };
}

describe("agent install network", () => {
  test.each(INSTALLING)(
    "%s installs on the public network and runs on its allowlist",
    async (agent, install, run) => {
      const { sandbox, ran } = await runTrial(agent);
      expect(sandbox.options.network).toEqual(PUBLIC);
      expect(ran(install).map((exec) => exec.network)).toEqual([PUBLIC]);
      expect(ran(run).map((exec) => exec.network)).toEqual([AGENT_NETWORK]);
      expect(ran("collect-artifacts").map((exec) => exec.network)).toEqual([AGENT_NETWORK]);
      expect(ran("/tests/test.sh").at(-1)?.network).toEqual({ mode: "no-network" });
    },
  );

  test.concurrent.each(INSTALLING)(
    "%s never runs when its network cannot be limited",
    async (agent, install, run) => {
      const { result, sandbox, ran } = await runTrial(agent, {
        onNetwork() {
          throw new Error("network update refused");
        },
      });
      expect(ran(install)).toHaveLength(1);
      expect(ran(run)).toEqual([]);
      expect(ran("collect-artifacts")).toEqual([]);
      expect(ran("/tests/test.sh")).toEqual([]);
      expect(result.exception_info).toMatchObject({
        exception_message: expect.stringContaining("network update refused"),
      });
      expect(result.verifier_result).toBeNull();
      expect(sandbox.closed).toBe(true);
    },
  );

  test("retries a network change that fails once, without reinstalling", async () => {
    let attempts = 0;
    const { ran } = await runTrial("codex", {
      onNetwork() {
        attempts += 1;
        if (attempts === 1) throw new Error("blip");
      },
    });
    expect(ran("npm install -g")).toHaveLength(1);
    expect(ran("codex exec").map((exec) => exec.network)).toEqual([AGENT_NETWORK]);
  });

  test("a failed install neither opens the network to the agent nor runs it", async () => {
    let restricted = false;
    const install = installAgent(
      {
        restrictNetwork: async () => {
          restricted = true;
        },
      },
      async () => {
        throw new Error("tls error");
      },
      { backoffMs: 1 },
    );
    await expect(install).rejects.toThrow("tls error");
    expect(restricted).toBe(false);

    // The trial's time runs out while the install is still being retried.
    const { result, ran } = await runTrial(
      "codex",
      { onExec: (command) => (command.includes("npm install -g") ? FAILED : undefined) },
      { timeoutSec: 1 },
    );
    expect(ran("codex exec")).toEqual([]);
    expect(ran("collect-artifacts").map((exec) => exec.network)).toEqual([AGENT_NETWORK]);
    expect(result.exception_info).toMatchObject({ exception_type: "AgentTimeoutError" });
  });

  test.each([
    ["an agent that installs nothing", "oracle", {}, {}],
    ["a driver that cannot limit a running sandbox", "codex", { fixedNetwork: true }, {}],
    ["a task without a public environment", "codex", {}, { environment: "allow_internet = false" }],
  ] as const)("%s starts on the agent's network", async (_case, agent, behavior, task) => {
    const { sandbox } = await runTrial(agent, behavior, task);
    expect(sandbox.options.network).toEqual(AGENT_NETWORK);
  });

  test("a code review task never leaves no-network", async () => {
    const { sandbox } = await runTrial(
      "nop",
      {},
      { metadata: '[metadata]\nsource = "code_review"' },
    );
    expect(sandbox.options.network).toEqual({ mode: "no-network" });
    expect(sandbox.execs.every((exec) => exec.network.mode === "no-network")).toBe(true);
  });
});
