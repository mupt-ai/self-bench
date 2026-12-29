import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptsImages,
  gatewayModelId,
  gatewayTrial,
  pinnedThinking,
  trialRoute,
} from "../src/evaluation/trials/gateway.js";
import { solverTrialOptions } from "../src/evaluation/trials/solver-arguments.js";
import type { EvaluationInput, Harness } from "../src/evaluation/types.js";
import { gatewayConnection } from "../src/gateway/connection.js";
import { harnessIds } from "../src/gateway/routing.js";
import { readTrialKey } from "../src/gateway/trial-key.js";
import { ensureSystemDeps } from "../src/harnesses/native/agent-setup.js";
import { buildCodexConfig } from "../src/harnesses/native/agents/codex.js";
import { runCommand } from "../src/lib/process.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

const SECRET = "s".repeat(40);
const CREDENTIAL = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";

function input(provider: string, modelName: string, thinking?: string): EvaluationInput {
  return {
    modelName,
    ...(thinking ? { thinking } : {}),
    credentials: { provider, auth: "api-key", modelCredentialId: CREDENTIAL },
  } as EvaluationInput;
}

function connect(trialInput: EvaluationInput, harness: Harness) {
  const thinking = pinnedThinking(harness, trialInput.thinking);
  return gatewayConnection("https://api.selfbench.test", SECRET, {
    orgId: 7,
    credentialId: CREDENTIAL,
    model: gatewayModelId(trialInput),
    ...(thinking ? { thinking } : {}),
    tags: { run: "r1", trial: "r1/0", harness },
  });
}

test("Codex speaks HTTPS to the gateway and disables websockets/view_image when requested", () => {
  expect(
    solverTrialOptions(
      "task",
      "jobs",
      { agent: "harbor_gateway:GatewayCodex", model: "openai/gpt-6-sol", agentArguments: [] },
      "modal",
    ).agent,
  ).toBe("harbor_gateway:GatewayCodex");
  const base = buildCodexConfig({ openAiBaseUrl: "https://gateway.example/v1" });
  expect(base.features).toBeUndefined();
  expect(base.web_search).toBe("disabled");
  expect(base.model_providers).toEqual({
    selfbench_gateway: {
      name: "SelfBench Gateway",
      base_url: "https://gateway.example/v1",
      env_key: "OPENAI_API_KEY",
      wire_api: "responses",
      supports_websockets: false,
    },
  });
  const noVision = buildCodexConfig({
    openAiBaseUrl: "https://gateway.example/v1",
    viewImage: false,
  });
  expect(noVision.features).toEqual({ view_image: false });
});

test("Codex and Claude Code install without system Node packages", async () => {
  expect(
    solverTrialOptions(
      "task",
      "jobs",
      {
        agent: "harbor_gateway:SelfBenchClaudeCode",
        model: "anthropic/claude-opus-5-5",
        agentArguments: [],
      },
      "modal",
    ).agent,
  ).toBe("harbor_gateway:SelfBenchClaudeCode");
  const fake = createFakeTaskEnv({
    onExec: (cmd) =>
      cmd.startsWith("command -v") ? { stdout: "", stderr: "", exitCode: 1 } : undefined,
  });
  const env = await fake.factory("modal").start({
    source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
    network: { mode: "public" },
    env: {},
  });
  await ensureSystemDeps(env, ["curl", "bash", "nodejs", "npm", "procps", "git"]);
  const install = fake.starts[0]?.execs.find((e) => e.command.includes("apt-get install"));
  expect(install?.command).not.toContain("nodejs");
  expect(install?.command).not.toContain("npm");

  // Run it where curl, bash and procps (its pkill) are there and git isn't: apt is asked for git
  // alone.
  const bin = await mkdtemp(join(tmpdir(), "sb-deps-"));
  try {
    for (const name of ["curl", "bash", "pkill", "rm"])
      await writeFile(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(bin, "apt-get"), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    const ran = await runCommand("/bin/sh", ["-c", install?.command ?? ""], { env: { PATH: bin } });
    expect(ran.stdout).toContain("install -y --no-install-recommends git\n");
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

const gatewayKinds = [
  ["openai", "openai/gpt-6-sol"],
  ["anthropic", "anthropic/claude-opus-5-5"],
  ["openrouter", "openrouter/anthropic/claude-sonnet-5"],
  ["vercel-ai-gateway", "vercel-ai-gateway/anthropic/claude-sonnet-5"],
  ["custom", "openai/acme-coder"],
  ["meta", "meta/muse-spark-1.3"],
] as const;

for (const [provider, modelName] of gatewayKinds) {
  test(`a ${provider} API key reaches every harness through the gateway`, () => {
    const trialInput = input(provider, modelName, "high");
    const gatewayModel = provider === "custom" ? "custom/acme-coder" : modelName;
    const request = `dari/model/${gatewayModel}`;
    // The worker's host credentials never reach a trial, and neither does the provider's key.
    const env = {
      PATH: "/bin",
      OPENAI_API_KEY: "raw-openai",
      ANTHROPIC_API_KEY: "raw-anthropic",
      OPENROUTER_API_KEY: "raw-openrouter",
      AI_GATEWAY_API_KEY: "raw-vercel",
      META_API_KEY: "raw-meta",
    };
    const original = { ...env };
    // Muse Code runs only on Meta keys, and stays direct on them.
    const harnesses = harnessIds.filter((harness) => harness !== "muse-code");
    for (const harness of harnesses) {
      expect(trialRoute(trialInput, harness)).toBe("gateway");
      const connection = connect(trialInput, harness);
      const trial = gatewayTrial(trialInput, harness, modelName, env, connection);
      expect(trial.extraAllowedHosts).toEqual(["api.selfbench.test"]);
      expect(Object.values(trial.child).filter((value) => value?.startsWith("raw-"))).toEqual([]);
      const keyed = Object.entries(trial.child).filter(([name]) => name !== "PATH");
      // The key pins the model, and the level for every harness but Claude Code.
      const key = readTrialKey(connection.key, SECRET);
      expect(key).toMatchObject({ orgId: 7, credentialId: CREDENTIAL, model: gatewayModel });
      expect(key?.thinking).toBe(harness === "claude-code" ? undefined : "high");
      expect(key?.tags).toEqual({ run: "r1", trial: "r1/0", harness });
      if (harness === "claude-code") {
        expect(trial).toMatchObject({
          model: request,
          agent: "harbor_gateway:SelfBenchClaudeCode",
          agentArguments: ["--agent-kwarg", "reasoning_effort=high"],
        });
        expect(Object.fromEntries(keyed)).toEqual({
          ANTHROPIC_API_KEY: connection.key,
          ANTHROPIC_BASE_URL: "https://api.selfbench.test/gateway",
        });
      } else if (harness === "pi") {
        expect(trial).toMatchObject({
          model: `openai/${request}`,
          agent: "harbor_gateway:GatewayPi",
        });
        expect(trial.agentArguments.slice(0, 2)).toEqual([
          "--agent-kwarg",
          "model_api=openai-completions",
        ]);
        expect(trial.agentArguments[3]).toStartWith("model_details=");
        // The key itself is read from the environment, never written to the file.
        expect(trial.agentArguments.join(" ")).not.toContain(connection.key);
      } else {
        expect(trial.model).toBe(`openai/${request}`);
        expect(trial.agent).toBe(harness === "codex" ? "harbor_gateway:GatewayCodex" : harness);
        // The gateway pins the level; Mini-SWE-Agent and Terminus 2 send none ("none" is refused).
        expect(trial.agentArguments).toEqual(
          harness !== "codex"
            ? []
            : [
                "--agent-kwarg",
                "reasoning_effort=high",
                // Codex's image tool only for a model the catalog lists as reading images.
                ...(acceptsImages(trialInput) ? [] : ["--agent-kwarg", "view_image=false"]),
              ],
        );
      }
      if (harness !== "claude-code") {
        expect(Object.fromEntries(keyed)).toEqual({
          OPENAI_API_KEY: connection.key,
          OPENAI_BASE_URL: "https://api.selfbench.test/gateway/v1",
          OPENAI_API_BASE: "https://api.selfbench.test/gateway/v1",
        });
      }
      const options = solverTrialOptions("task", "jobs", trial, "modal", trial.extraAllowedHosts);
      expect(options.extraAllowedHosts).toEqual(["api.selfbench.test"]);
      expect(options.model).toBe(trial.model);
    }
    expect(env).toEqual(original);
    // A gateway route never runs without its connection.
    expect(() => gatewayTrial(trialInput, "codex", modelName, env)).toThrow(
      "Model gateway connection is missing",
    );
  });
}
