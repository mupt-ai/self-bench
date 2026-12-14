import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinAgentContract } from "../../src/evaluation/agent-contract.js";
import { runClaudeCodeAgent } from "../../src/harnesses/native/agents/claude-code.js";
import { buildCodexConfig, runCodexAgent } from "../../src/harnesses/native/agents/codex.js";
import {
  loadVerifiedContract,
  runContractAgent,
  runOracleAgent,
  runSmokeAgent,
} from "../../src/harnesses/native/agents/contract-gates.js";
import { runMiniSweAgent } from "../../src/harnesses/native/agents/miniswe-terminus.js";
import { runMuseCodeAgent, runPiAgent } from "../../src/harnesses/native/agents/pi-muse.js";
import { buildMuseTrajectory } from "../../src/harnesses/native/muse-trajectory.js";
import { isParentCodexRollout } from "../../src/harnesses/native/trajectories.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

describe("native agent adapters", () => {
  test("buildCodexConfig pins HTTPS gateway, disables websockets/view_image, keeps OpenAI web_search, and sets Harbor subagent config", () => {
    const nonOpenAi = buildCodexConfig({
      model: "openai/dari/model/anthropic/claude-sonnet-4-6",
      openAiBaseUrl: "https://gw.selfbench.dev/v1",
      viewImage: false,
      subagentModel: "dari/model/anthropic/claude-haiku-4-5",
      subagentPrompt: "Be concise.",
    });
    expect(nonOpenAi.model_provider).toBe("selfbench_gateway");
    expect(nonOpenAi.web_search).toBe("disabled");
    expect((nonOpenAi.features as Record<string, unknown>).view_image).toBe(false);
    const providers = nonOpenAi.model_providers as Record<string, Record<string, unknown>>;
    expect(providers.selfbench_gateway?.supports_websockets).toBe(false);
    expect(nonOpenAi.agents).toEqual({
      enabled: true,
      default_subagent_model: "dari/model/anthropic/claude-haiku-4-5",
    });
    expect(nonOpenAi.developer_instructions).toBe("Be concise.");

    // OpenAI gateway models keep web search enabled unless explicitly disabled,
    // and omitted subagentPrompt falls back to the default delegation prompt.
    const openAi = buildCodexConfig({
      model: "openai/dari/model/openai/gpt-5",
      openAiBaseUrl: "https://gw.selfbench.dev/v1",
      subagentModel: "dari/model/openai/gpt-5-mini",
    });
    expect(openAi.web_search).toBeUndefined();
    expect(openAi.developer_instructions).toContain("move all implementation to subagents");
  });

  test("isParentCodexRollout distinguishes parent sessions from subagent rollouts", () => {
    expect(isParentCodexRollout([{ type: "session_meta", payload: { source: "exec" } }])).toBe(
      true,
    );
    expect(
      isParentCodexRollout([{ type: "session_meta", payload: { source: { subagent: "review" } } }]),
    ).toBe(false);
  });

  test("runCodexAgent and runClaudeCodeAgent configure subagent delegation and gateway env", async () => {
    const fake = createFakeTaskEnv();
    const env = await fake.factory("modal").start({
      source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "public" },
      env: {},
    });
    await runCodexAgent({
      env,
      instruction: "Fix bug",
      model: "openai/gpt-5",
      kwargs: { subagent_model: "openai/gpt-5-mini", subagent_prompt: "Delegate fast." },
      skills: [],
      processEnv: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gw.test/v1" },
      timeoutMs: 60_000,
    });
    const configToml = fake.starts[0]?.writes.get("/tmp/codex-home/config.toml")?.toString("utf8");
    expect(configToml).toContain("supports_websockets = false");
    expect(configToml).toContain('default_subagent_model = "openai/gpt-5-mini"');
    expect(configToml).toContain('developer_instructions = "Delegate fast."');

    const oracleDir = await mkdtemp(join(tmpdir(), "sb-oracle-"));
    try {
      await Bun.write(join(oracleDir, "solution", "solve.sh"), "#!/bin/bash\nexit 0\n");
      await runOracleAgent(
        { env, instruction: "", kwargs: {}, skills: [], processEnv: {}, timeoutMs: 60_000 },
        oracleDir,
      );
      const solveExec = fake.starts[0]?.execs.find((e) => e.command.includes("/solution/solve.sh"));
      expect(solveExec?.options.cwd).toBe("/app");
    } finally {
      await rm(oracleDir, { recursive: true, force: true });
    }
    await runMiniSweAgent({
      env,
      instruction: "Fix it",
      model: "openai/gpt-5",
      kwargs: {},
      skills: [],
      processEnv: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gw.test/v1" },
      timeoutMs: 60_000,
    });
    const msExec = fake.starts[0]?.execs.find((e) => e.command.includes("mini-swe-agent "));
    expect(msExec?.command).not.toContain("--cost-limit");

    const claudeFake = createFakeTaskEnv();
    const claudeEnv = await claudeFake.factory("modal").start({
      source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "public" },
      env: {},
    });
    await runClaudeCodeAgent({
      env: claudeEnv,
      instruction: "Solve",
      model: "anthropic/claude-sonnet-4-6",
      kwargs: { subagent_model: "anthropic/claude-haiku-4-5", subagent_prompt: "Stay focused." },
      skills: [],
      processEnv: { ANTHROPIC_API_KEY: "ak", ANTHROPIC_BASE_URL: "https://gw.test/anthropic" },
      timeoutMs: 60_000,
    });
    const claudeExec = claudeFake.starts[0]?.execs.find((e) =>
      e.command.includes("claude --verbose"),
    );
    expect(claudeExec?.options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("anthropic/claude-haiku-4-5");
    expect(claudeExec?.options.env?.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
    expect(claudeExec?.command).toContain("--append-system-prompt");
  });

  test("Pi bootstrap stops on a blocked or corrupt Node download before installing Pi", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-pi-bootstrap-"));
    try {
      const fake = createFakeTaskEnv();
      const { env } = await fake.factory({} as never);
      let install = "";
      await runPiAgent({
        env: {
          ...env,
          exec: async (command) => {
            if (command.includes("npm install -g")) install = command;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        instruction: "hello",
        model: "provider/model",
        kwargs: {},
        skills: [],
        processEnv: {},
        timeoutMs: 1000,
      });
      for (const [name, body] of Object.entries({
        curl: 'while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done; [ "$#" -ge 2 ] || exit 99; if [ "$MODE" = blocked ]; then echo "network blocked" >&2; exit 35; fi; printf corrupt > "$2"',
        uname: "echo x86_64",
        ldd: "echo glibc",
        tar: 'echo "unexpected unpack" >&2; exit 99',
        npm: 'echo "unexpected install" >&2; exit 99',
      })) {
        const path = join(dir, name);
        await writeFile(
          path,
          `#!/bin/bash
${body}
`,
        );
        await chmod(path, 0o755);
      }
      for (const mode of ["blocked", "corrupt"]) {
        const results = Bun.spawnSync(["bash", "-c", install], {
          env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, MODE: mode },
        });
        expect(results.exitCode).toBe(mode === "blocked" ? 35 : 1);
        expect(results.stderr.toString()).not.toContain("unexpected");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runPiAgent writes custom models.json, adds -- guard, and supports Dari capture", async () => {
    const fake = createFakeTaskEnv();
    const env = await fake.factory("modal").start({
      source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "public" },
      env: {},
    });
    await runPiAgent(
      {
        env,
        instruction: "--leading-dash prompt",
        model: "openai/gpt-5",
        kwargs: { model_api: "openai-completions", model_details: { contextWindow: 128000 } },
        skills: [],
        processEnv: { OPENAI_API_KEY: "key", OPENAI_BASE_URL: "https://gw.test/v1" },
        timeoutMs: 60_000,
      },
      { dariCapture: true },
    );
    const modelsJson = JSON.parse(
      fake.starts[0]?.writes.get("/tmp/harbor-pi-agent/models.json")?.toString("utf8") ?? "{}",
    );
    expect(modelsJson.providers["harbor-endpoint"].models[0].contextWindow).toBe(128000);
    const piExec = fake.starts[0]?.execs.find((e) => e.command.includes("pi --print"));
    expect(piExec?.command).toContain(" -- '--leading-dash prompt'");
    expect(piExec?.command).toContain("--extension '/logs/agent/dari_capture.cjs'");
    expect(piExec?.options.env?.SELFBENCH_DARI_BILLING_PATH).toBe("/logs/agent/dari-billing.jsonl");
  });

  test("runContractAgent verifies contract digest and rejects tampered contracts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-contract-"));
    try {
      const pinned = pinAgentContract({
        version: 1,
        name: "my-agent",
        protocol: "openai-completions",
        run_cmd: "echo running $INSTRUCTION_FILE",
      });
      const goodPath = join(dir, "good.json");
      await writeFile(goodPath, JSON.stringify(pinned));
      expect((await loadVerifiedContract(goodPath)).name).toBe("my-agent");

      const badPath = join(dir, "bad.json");
      await writeFile(badPath, JSON.stringify({ ...pinned, run_cmd: "echo tampered" }));
      await expect(loadVerifiedContract(badPath)).rejects.toThrow("digest mismatch");

      const fake = createFakeTaskEnv();
      const env = await fake.factory("modal").start({
        source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "public" },
        env: {},
      });
      await runContractAgent({
        env,
        instruction: "Do work",
        model: "openai/gpt-5",
        kwargs: { contract_path: goodPath },
        skills: [],
        processEnv: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gw.test/v1" },
        timeoutMs: 60_000,
      });
      const runCall = fake.starts[0]?.execs.find((e) => e.command.includes("echo running"));
      expect(runCall?.options.env?.INSTRUCTION_FILE).toBe("/tmp/selfbench-instruction.md");
      expect(runCall?.options.env?.OPENAI_API_KEY).toBe("k");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runSmokeAgent stages smoke.sh from SELFBENCH_SMOKE_DIR and restores /app", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-smoke-"));
    try {
      await Bun.write(join(dir, "smoke.sh"), "#!/bin/bash\necho ok\n");
      const fake = createFakeTaskEnv();
      const env = await fake.factory("modal").start({
        source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "public" },
        env: {},
      });
      await runSmokeAgent({
        env,
        instruction: "",
        kwargs: {},
        skills: [],
        processEnv: { SELFBENCH_SMOKE_DIR: dir },
        timeoutMs: 60_000,
      });
      expect(
        fake.starts[0]?.writes.get("/opt/selfbench-environment/smoke.sh")?.toString("utf8"),
      ).toContain("echo ok");
      expect(
        fake.starts[0]?.execs.some((e) => e.command.includes("git -C /app reset -q --hard")),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runMuseCodeAgent disables contributor mode and converts session logs to ATIF", async () => {
    const fake = createFakeTaskEnv();
    const env = await fake.factory("modal").start({
      source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "public" },
      env: {},
    });
    await runMuseCodeAgent({
      env,
      instruction: "Fix tests",
      model: "meta/muse-spark-1.2",
      kwargs: { bearer_base_url: "https://gw.test/v1" },
      skills: [],
      processEnv: { META_API_KEY: "mk" },
      timeoutMs: 60_000,
    });
    const runCall = fake.starts[0]?.execs.find((e) => e.command.includes("muse exec"));
    expect(runCall?.command).toContain("--contributor-mode off");
    expect(runCall?.command).toContain("--disable-web-tools");
    expect(runCall?.command).toContain('endpoint_transport.auth="bearer"');

    const mainLog = [
      JSON.stringify({
        payload_type: "runtime.user_intent.accepted",
        payload: { refill_blocks: [{ kind: "text", text: "Fix tests" }] },
      }),
      JSON.stringify({
        payload_type: "runtime.session",
        payload: { kind: "run", event: { kind: "model_response_created", response_id: "r1" } },
      }),
      JSON.stringify({
        payload_type: "runtime.session",
        payload: { kind: "run", event: { kind: "model_text", response_id: "r1", text: "Done." } },
      }),
      JSON.stringify({
        payload_type: "runtime.session",
        payload: {
          kind: "run",
          event: {
            kind: "model_completed",
            model: "muse-spark-1.2",
            usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40 },
          },
        },
      }),
    ].join("\n");
    const subLog = JSON.stringify({
      payload_type: "runtime.session",
      payload: {
        kind: "run",
        event: {
          kind: "model_completed",
          model: "muse-spark-1.2",
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      },
    });
    const traj = buildMuseTrajectory(mainLog, [subLog], {
      name: "muse-code",
      version: "native",
      model_name: "meta/muse-spark-1.2",
    });
    expect(traj.schema_version).toBe("ATIF-v1.6");
    expect((traj.final_metrics as Record<string, number>).total_prompt_tokens).toBe(150);
    expect((traj.final_metrics as Record<string, number>).total_completion_tokens).toBe(30);
    expect((traj.final_metrics as Record<string, number>).total_cached_tokens).toBe(40);
  });
});
