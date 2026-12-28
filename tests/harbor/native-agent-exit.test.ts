import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeCodeAgent } from "../../src/harnesses/native/agents/claude-code.js";
import { runCodexAgent } from "../../src/harnesses/native/agents/codex.js";
import { runMiniSweAgent } from "../../src/harnesses/native/agents/miniswe-terminus.js";
import {
  type AgentRunContext,
  preparePiCommand,
  runMuseCodeAgent,
} from "../../src/harnesses/native/agents/pi-muse.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

const AGENTS: ReadonlyArray<
  readonly [name: string, run: string, agent: (ctx: AgentRunContext) => Promise<unknown>]
> = [
  ["claude", "claude --verbose", (ctx) => runClaudeCodeAgent(ctx)],
  ["codex", "codex exec", (ctx) => runCodexAgent(ctx)],
  ["muse", "muse exec", runMuseCodeAgent],
  ["mini-swe-agent", "mini-swe-agent.trajectory.json", runMiniSweAgent],
  ["pi", "pi --print", async (ctx) => (await preparePiCommand(ctx, "pi"))()],
];

/** Runs the agent's own command line in bash, with the agent replaced by a script that exits. */
async function runWithExit(
  name: string,
  run: string,
  agent: (ctx: AgentRunContext) => Promise<unknown>,
  exitCode: number,
) {
  const root = await mkdtemp(join(tmpdir(), "sb-agent-exit-"));
  try {
    const bin = join(root, ".local", "bin");
    const script = async (file: string, body: string) => {
      await Bun.write(join(bin, file), `#!/bin/bash\n${body}\n`);
      await chmod(join(bin, file), 0o755);
    };
    await script(name, `echo "subscription ended"; exit ${exitCode}`);
    await script("stdbuf", 'shift; exec "$@"');
    await mkdir(join(root, "logs"));
    await Bun.write(join(root, "claude-instruction.txt"), "Fix it.");
    const fake = createFakeTaskEnv({
      onExec(command, options) {
        if (!command.includes(run)) return;
        const local = command
          .replaceAll("/logs/agent", join(root, "logs"))
          .replaceAll("/tmp/claude-instruction.txt", join(root, "claude-instruction.txt"));
        const result = Bun.spawnSync(["bash", "-c", local], {
          cwd: root,
          env: { ...options.env, HOME: root, PATH: `${bin}:${process.env.PATH}` },
        });
        return {
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        };
      },
    });
    const env = await fake.factory("e2b").start({
      source: { contextDir: root, taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "public" },
      env: {},
    });
    await agent({
      env,
      instruction: "Fix it.",
      model: "openai/test",
      kwargs: {},
      skills: [],
      processEnv: { OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k", META_API_KEY: "k" },
      timeoutMs: 60_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each(AGENTS)("%s fails its trial when it exits non-zero", async (name, run, agent) => {
  await runWithExit(name, run, agent, 0);
  await expect(runWithExit(name, run, agent, 3)).rejects.toThrow(/exited 3: subscription ended/);
});
