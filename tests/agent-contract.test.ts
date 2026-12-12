import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  loadVerifiedContract,
  runContractAgent,
} from "../src/harnesses/native/agents/contract-gates.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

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

test("native ContractAgent verifies digest, retries install, stages instruction, and enforces secrets", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "selfbench-contract-ts-"));
  const contract = parseAndPinAgentContract(SAMPLE_YAML);
  const contractPath = join(tempDir, "agent-contract.json");
  await writeFile(contractPath, JSON.stringify(contract));
  const tamperedPath = join(tempDir, "tampered.json");
  await writeFile(tamperedPath, JSON.stringify({ ...contract, run_cmd: "echo pwned" }));

  const loaded = await loadVerifiedContract(contractPath);
  expect(loaded.digest).toBe(agentContractDigest(contract));
  await expect(loadVerifiedContract(tamperedPath)).rejects.toThrow(/digest mismatch/i);

  let installAttempts = 0;
  let failRun = false;
  const fake = createFakeTaskEnv({
    onExec(command) {
      if (command.includes("install.sh")) {
        installAttempts += 1;
        if (installAttempts === 1) return { exitCode: 1, stdout: "", stderr: "tls error" };
      }
      if (failRun && command.includes("my-coder --model")) {
        return { exitCode: 127, stdout: "", stderr: "my-coder: not found" };
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
  });
  const env = await fake.factory("docker").start({
    source: {
      dockerImage: "busybox",
      contextDir: "/tmp",
      taskName: "t",
      resources: {},
      buildTimeoutSec: 60,
    },
    network: { mode: "no-network" },
    env: {},
  });
  const baseProcessEnv: NodeJS.ProcessEnv = {
    ANTHROPIC_API_KEY: "trial-key",
    ANTHROPIC_BASE_URL: "https://api.selfbench.test/gateway",
    SELFBENCH_THINKING: "high",
    MY_TOOL_TOKEN: "secret-val",
  };
  const runCtx = (processEnv: NodeJS.ProcessEnv) => ({
    env,
    instruction: "- Fix the bug",
    model: "dari/model/anthropic/claude-opus-5-5",
    kwargs: { contract_path: contractPath },
    skills: [],
    processEnv,
    timeoutMs: 30_000,
  });
  const metadata = await runContractAgent(runCtx(baseProcessEnv), { installBackoffMs: 1 });
  expect(installAttempts).toBe(2);
  expect(fake.starts[0]?.writes.get("/tmp/selfbench-instruction.md")?.toString("utf8")).toBe(
    "- Fix the bug",
  );
  const runCall = fake.starts[0]?.execs.at(-1);
  expect(runCall?.command).toContain("my-coder --model");
  expect(runCall?.command).toContain("/logs/agent/agent.txt");
  expect(runCall?.options?.env?.ANTHROPIC_API_KEY).toBe("trial-key");
  expect(runCall?.options?.env?.MODEL).toBe("dari/model/anthropic/claude-opus-5-5");
  expect(runCall?.options?.env?.MY_CODER_THINKING).toBe("high");
  expect(runCall?.options?.env?.MY_CODER_MODE).toBe("headless");
  expect(runCall?.options?.env?.MY_TOOL_TOKEN).toBe("secret-val");
  expect(metadata).toEqual({
    contract_name: "my-coder",
    contract_digest: agentContractDigest(contract),
    exit_code: 0,
  });

  // Non-zero run_cmd exit fails.
  failRun = true;
  await expect(runContractAgent(runCtx(baseProcessEnv), { installBackoffMs: 1 })).rejects.toThrow(
    /exited 127/,
  );
  failRun = false;

  // Missing required secret fails fast.
  const { MY_TOOL_TOKEN: _omitted, ...missingSecretEnv } = baseProcessEnv;
  await expect(runContractAgent(runCtx(missingSecretEnv), { installBackoffMs: 1 })).rejects.toThrow(
    /MY_TOOL_TOKEN/,
  );
});
