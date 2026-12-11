import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentContractInputSchema,
  parseAgentContractText,
} from "../src/contracts/agent-contract.js";
import { conditionRunsOn, conditionSchema } from "../src/contracts/conditions.js";
import { savedHarnessSchema } from "../src/contracts/saved-harnesses.js";
import {
  agentContractDigest,
  parseAndPinAgentContract,
  pinAgentContract,
} from "../src/evaluation/agent-contract.js";
import { runCondition } from "../src/evaluation/conditions.js";
import { protocolSupportedByProvider, routeSupportsHarness } from "../src/evaluation/models.js";
import {
  customEndpointApi,
  gatewayTrial,
  pinnedThinking,
} from "../src/evaluation/trials/gateway.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { gatewayConnection } from "../src/gateway/connection.js";
import { runCommand } from "../src/lib/process.js";

const runtime = fileURLToPath(new URL("../src/harnesses/harbor/runtime/", import.meta.url));
let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

const SAMPLE_YAML = `
# Declarative BYO agent contract
version: 1
name: my-coder
label: My Coder
protocol: anthropic-messages
install_cmd: |
  curl -fsSL https://example.com/install.sh | sh
run_cmd: |
  my-coder --model "$MODEL" --prompt-file "$INSTRUCTION_FILE"
env:
  MY_CODER_MODE: headless
  MY_CODER_FORMAT: json
secrets:
  - MY_TOOL_TOKEN
allowed_hosts:
  - packages.example.com
  - registry.npmjs.org
thinking_env: MY_CODER_THINKING
`;

test("parses YAML and JSON contracts, pins canonical SHA-256 digest, and rejects tampered digests", () => {
  const fromYaml = parseAndPinAgentContract(SAMPLE_YAML);
  expect(fromYaml.name).toBe("my-coder");
  expect(fromYaml.label).toBe("My Coder");
  expect(fromYaml.protocol).toBe("anthropic-messages");
  expect(fromYaml.install_cmd).toBe("curl -fsSL https://example.com/install.sh | sh");
  expect(fromYaml.run_cmd).toBe('my-coder --model "$MODEL" --prompt-file "$INSTRUCTION_FILE"');
  expect(fromYaml.env).toEqual({ MY_CODER_MODE: "headless", MY_CODER_FORMAT: "json" });
  expect(fromYaml.secrets).toEqual(["MY_TOOL_TOKEN"]);
  expect(fromYaml.allowed_hosts).toEqual(["packages.example.com", "registry.npmjs.org"]);
  expect(fromYaml.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

  // Same spec in JSON with reordered keys/lists and a different label produces the exact same digest.
  const fromJson = parseAndPinAgentContract(
    JSON.stringify({
      name: "my-coder",
      label: "Renamed Label",
      protocol: "anthropic-messages",
      run_cmd: fromYaml.run_cmd,
      install_cmd: fromYaml.install_cmd,
      env: { MY_CODER_FORMAT: "json", MY_CODER_MODE: "headless" },
      secrets: ["MY_TOOL_TOKEN", "MY_TOOL_TOKEN"],
      allowed_hosts: ["REGISTRY.NPMJS.ORG", "packages.example.com"],
      thinking_env: "MY_CODER_THINKING",
      digest: fromYaml.digest,
    }),
  );
  expect(fromJson.digest).toBe(fromYaml.digest);

  // Changing run_cmd with the old pinned digest fails verification.
  expect(() =>
    pinAgentContract({
      ...fromYaml,
      run_cmd: "my-coder --different",
      digest: fromYaml.digest,
    }),
  ).toThrow(/digest mismatch/i);
});

test("rejects reserved agent names, routing/provider env vars, and unsafe egress hosts", () => {
  for (const bad of [
    { name: "codex", run_cmd: "echo hi" },
    { name: "custom-a", run_cmd: "echo hi", env: { OPENAI_BASE_URL: "https://evil.test" } },
    { name: "custom-a", run_cmd: "echo hi", secrets: ["SELFBENCH_REGISTRY_PASSWORD"] },
    { name: "custom-a", run_cmd: "echo hi", allowed_hosts: ["localhost"] },
    { name: "custom-a", run_cmd: "echo hi", allowed_hosts: ["169.254.169.254"] },
    { name: "custom-a", run_cmd: "echo hi", allowed_hosts: ["metadata.google.internal"] },
    { name: "custom-a", run_cmd: "echo hi", allowed_hosts: ["*.npmjs.org"] },
  ])
    expect(agentContractInputSchema.safeParse(bad).success).toBe(false);
  expect(() => parseAgentContractText("   ")).toThrow(/empty/i);
});

test("saved harnesses, run conditions, provider routing, and gatewayTrial wire BYO contracts end-to-end", () => {
  const saved = savedHarnessSchema.parse({
    name: "My Coder Harness",
    contractYaml: SAMPLE_YAML,
  });
  expect(saved.agent).toBe("my-coder");
  expect(saved.contract?.name).toBe("my-coder");

  // Cannot mix built-in Harbor options with a BYO contract.
  expect(
    savedHarnessSchema.safeParse({
      name: "Bad Mix",
      contractYaml: SAMPLE_YAML,
      harnessOptions: { codex: { disable_web_search: true } },
    }).success,
  ).toBe(false);

  if (!saved.contract) throw new Error("expected contract");
  const pinned = pinAgentContract(saved.contract);
  const condition = runCondition(conditionSchema.parse({ name: "My Coder", contract: pinned }));
  expect(condition.harness).toBe("my-coder");
  expect(condition.contract?.digest).toBe(pinned.digest);
  expect(conditionRunsOn(undefined, "my-coder")).toBe(false);
  expect(conditionRunsOn(condition, "my-coder")).toBe(true);
  expect(conditionRunsOn(condition, "codex")).toBe(false);
  const changed = runCondition(
    conditionSchema.parse({
      name: "My Coder",
      contract: { ...pinned, run_cmd: "my-coder --v2", digest: undefined },
    }),
  );
  expect(changed.id).not.toBe(condition.id);

  // Protocol-driven provider compatibility: anthropic-messages runs on Anthropic & OpenRouter, not OpenAI.
  expect(protocolSupportedByProvider("anthropic-messages", "anthropic")).toBe(true);
  expect(protocolSupportedByProvider("anthropic-messages", "openrouter")).toBe(true);
  expect(protocolSupportedByProvider("anthropic-messages", "openai")).toBe(false);
  expect(
    routeSupportsHarness({ provider: "openrouter", harnesses: ["codex"] }, "my-coder", pinned),
  ).toBe(true);
  expect(
    routeSupportsHarness({ provider: "openai", harnesses: ["codex"] }, "my-coder", pinned),
  ).toBe(false);

  const input = {
    modelName: "custom/my-model",
    thinking: "high",
    credentials: { provider: "custom", auth: "api-key", modelCredentialId: "cred-1" },
  } as EvaluationInput;
  expect(customEndpointApi(input, "my-coder", pinned)).toEqual({ api: "anthropic-messages" });
  expect(pinnedThinking("my-coder", "high")).toBe("high");

  const conn = gatewayConnection("https://api.selfbench.test", "s".repeat(40), {
    orgId: 1,
    credentialId: "cred-1",
    model: "custom/my-model",
    tags: { run: "r1", trial: "r1/0", harness: "my-coder" },
  });
  const trial = gatewayTrial(
    input,
    "my-coder",
    input.modelName,
    { OPENAI_API_KEY: "must-be-stripped" },
    conn,
    { spec: pinned, path: "/tmp/agent-contract.json" },
  );
  expect(trial.agent).toBe("harbor_agents:ContractAgent");
  expect(trial.agentArguments).toEqual([
    "--agent-kwarg",
    'contract_path="/tmp/agent-contract.json"',
  ]);
  expect(trial.child.OPENAI_API_KEY).toBeUndefined();
  expect(trial.child.ANTHROPIC_API_KEY).toBe(conn.key);
  expect(trial.child.ANTHROPIC_BASE_URL).toBe(conn.anthropicBase);
  expect(trial.child.SELFBENCH_THINKING).toBe("high");
  expect(trial.extraAllowedHosts).toEqual([
    "api.selfbench.test",
    "packages.example.com",
    "registry.npmjs.org",
  ]);
});

test("Python ContractAgent matches TS digest, retries install, stages instruction, and enforces secrets", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "selfbench-contract-py-"));
  const contract = parseAndPinAgentContract(SAMPLE_YAML);
  const contractPath = join(tempDir, "agent-contract.json");
  await writeFile(contractPath, JSON.stringify(contract));
  const tamperedPath = join(tempDir, "tampered.json");
  await writeFile(tamperedPath, JSON.stringify({ ...contract, run_cmd: "echo pwned" }));

  const script = `import asyncio, os, sys, types
sys.path.insert(0, sys.argv[1])
class BaseAgent:
    def __init__(self, logs_dir=None, model_name=None, **kwargs):
        self.logs_dir = logs_dir
        self.model_name = model_name
        self.environment_logs_dir = "/logs/agent"
for name in ["harbor", "harbor.agents", "harbor.agents.base", "harbor.agents.installed", "harbor.agents.installed.base"]:
    sys.modules[name] = types.ModuleType(name)
class NonZeroAgentExitCodeError(RuntimeError): pass
sys.modules["harbor.agents.base"].BaseAgent = BaseAgent
sys.modules["harbor.agents.installed.base"].NonZeroAgentExitCodeError = NonZeroAgentExitCodeError

import harbor_agents
assert harbor_agents.canonical_contract_digest(
    harbor_agents.load_verified_contract(sys.argv[2])
) == sys.argv[4]

# Tampered contract digest is rejected before any sandbox command runs.
try:
    harbor_agents.ContractAgent(contract_path=sys.argv[3])
    raise AssertionError("tampered digest must be rejected")
except ValueError as err:
    assert "digest mismatch" in str(err)

os.environ.update(
    ANTHROPIC_API_KEY="trial-key",
    ANTHROPIC_BASE_URL="https://api.selfbench.test/gateway",
    SELFBENCH_THINKING="high",
    MY_TOOL_TOKEN="secret-val",
)
waits = []
async def fake_sleep(s): waits.append(s)
harbor_agents.asyncio = types.SimpleNamespace(sleep=fake_sleep)

class Env:
    def __init__(self):
        self.calls = []
        self.install_attempts = 0
        self.fail_run = False
    async def exec(self, command, env=None):
        self.calls.append((command, env))
        if "install.sh" in command:
            self.install_attempts += 1
            if self.install_attempts == 1:
                return types.SimpleNamespace(return_code=1, stdout="", stderr="tls error")
        if self.fail_run and "my-coder --model" in command:
            return types.SimpleNamespace(return_code=127, stdout="", stderr="my-coder: not found")
        return types.SimpleNamespace(return_code=0, stdout="ok", stderr="")

async def check():
    agent = harbor_agents.ContractAgent(model_name="dari/model/anthropic/claude-opus-5-5", contract_path=sys.argv[2])
    env = Env()
    await agent.setup(env)
    assert env.install_attempts == 2 and waits == [10], (env.install_attempts, waits)
    ctx = types.SimpleNamespace()
    await agent.run("- Fix the bug", env, ctx)
    stage_cmd, _ = env.calls[-2]
    run_cmd, run_env = env.calls[-1]
    assert "/tmp/selfbench-instruction.md" in stage_cmd and "- Fix the bug" in stage_cmd
    assert "my-coder --model" in run_cmd and "/logs/agent/agent.txt" in run_cmd
    assert run_env["ANTHROPIC_API_KEY"] == "trial-key"
    assert run_env["MODEL"] == "dari/model/anthropic/claude-opus-5-5"
    assert run_env["MY_CODER_THINKING"] == "high"
    assert run_env["MY_CODER_MODE"] == "headless"
    assert run_env["MY_TOOL_TOKEN"] == "secret-val"
    assert ctx.metadata == {"contract_name": "my-coder", "contract_digest": sys.argv[4], "exit_code": 0}
    # Non-zero run_cmd exit raises Harbor's NonZeroAgentExitCodeError (non-retryable).
    env.fail_run = True
    try:
        await agent.run("- Fix the bug", env, ctx)
        raise AssertionError("non-zero run_cmd must fail")
    except NonZeroAgentExitCodeError as err:
        assert "exit 127" in str(err) and ctx.metadata["exit_code"] == 127
    env.fail_run = False
    # Missing required secret fails fast.
    del os.environ["MY_TOOL_TOKEN"]
    try:
        await agent.run("- Fix the bug", env, ctx)
        raise AssertionError("missing secret must fail")
    except RuntimeError as err:
        assert "MY_TOOL_TOKEN" in str(err)

asyncio.run(check())
print("ok")
`;
  const result = await runCommand("python3", [
    "-I",
    "-c",
    script,
    runtime,
    contractPath,
    tamperedPath,
    agentContractDigest(contract),
  ]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("ok");
});
