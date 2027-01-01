import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTrialFailure } from "../../src/evaluation/failure-classifier.js";
import { collectArtifacts } from "../../src/harbor/runner/agent-work.js";
import { runNativeRegrade } from "../../src/harbor/runner/regrade.js";
import { runNativeTrial } from "../../src/harbor/runner/trial-runner.js";
import { parseVerifierRewards } from "../../src/harbor/runner/verifier.js";
import {
  resolveAgentNetwork,
  resolveVerifierEnv,
  resolveVerifierNetwork,
} from "../../src/harbor/tasks/task-config.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

async function writeTask(dir: string, separate = false): Promise<void> {
  await Bun.write(
    join(dir, "task.toml"),
    `version = "1.0"
[task]
name = "sample-task"
[agent]
timeout_sec = 60
network_mode = "allowlist"
allowed_hosts = ["registry.npmjs.org"]
[verifier]
timeout_sec = 60
${separate ? 'environment_mode = "separate"\n' : ""}network_mode = "no-network"
[environment]
build_timeout_sec = 60
`,
  );
  await Bun.write(join(dir, "instruction.md"), "Fix the failing test.\n");
  await Bun.write(join(dir, "environment", "Dockerfile"), "FROM ubuntu:24.04\n");
  await Bun.write(
    join(dir, "tests", "test.sh"),
    "#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n",
  );
  await Bun.write(join(dir, "solution", "solve.sh"), "#!/bin/bash\necho solved\n");
}

describe("native trial runner & verifier", () => {
  test("resolves agent/verifier network policies and verifier env without reading host env", () => {
    const config = {
      agent: { network_mode: "allowlist", allowed_hosts: ["pypi.org"] },
      verifier: { network_mode: "no-network" },
    };
    expect(resolveAgentNetwork(config, ["gw.selfbench.dev"])).toEqual({
      mode: "allowlist",
      allowedHosts: ["pypi.org", "gw.selfbench.dev"],
    });
    expect(resolveVerifierNetwork(config)).toEqual({ mode: "no-network" });
    expect(
      resolveVerifierEnv({ A: "${JUDGE_KEY}", B: "${MISSING:-fallback}", C: "literal" }, [
        "JUDGE_KEY=secret-1",
      ]),
    ).toEqual({ A: "secret-1", B: "fallback", C: "literal", JUDGE_KEY: "secret-1" });
  });

  test("Codex auth errors survive tee and never reach the verifier", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-codex-failure-"));
    try {
      await writeTask(join(root, "task"));
      const fake = createFakeTaskEnv({
        onExec(command) {
          if (!command.includes("codex exec")) return;
          const script = command.replace("/logs/agent/codex.txt", "codex.txt");
          const result = Bun.spawnSync(
            [
              "bash",
              "-c",
              `codex() { echo '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized"}}'; echo 'closing turn.failed stream' >&2; return 1; }; ${script}`,
            ],
            { cwd: root, env: { ...process.env, HOME: root } },
          );
          return {
            exitCode: result.exitCode,
            stdout: result.stdout.toString(),
            stderr: result.stderr.toString(),
          };
        },
      });
      const { result } = await runNativeTrial({
        taskPath: join(root, "task"),
        jobsPath: join(root, "jobs"),
        jobName: "solver",
        environment: "e2b",
        agent: "codex",
        model: "openai/test",
        env: { OPENAI_API_KEY: "dummy", OPENAI_BASE_URL: "https://example.test/v1" },
        taskEnvFactory: fake.factory,
      });
      expect(fake.starts[0]?.writes.get("/var/tmp/codex-home/config.toml")?.toString()).toContain(
        'env_key = "OPENAI_API_KEY"',
      );
      expect(result.exception_info).toMatchObject({
        exception_message: "Codex provider authentication failed",
      });
      expect(result.verifier_result).toBeNull();
      expect(result.verifier).toBeUndefined();
      const failure = (error: string) =>
        classifyTrialFailure({ outcome: "failed", phase: "solve", solverStarted: true, error });
      expect(
        failure((result.exception_info as { exception_message: string }).exception_message),
      ).toBe("infra_fatal");
      expect(failure("codex exited 1: unexpected status 401 Unauthorized")).toBe("task_failure");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runNativeTrial executes shared-mode oracle + verifier and writes Harbor-compatible result.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-native-trial-"));
    try {
      const taskDir = join(root, "task");
      const jobsDir = join(root, "jobs");
      await writeTask(taskDir, false);
      const fake = createFakeTaskEnv({
        files: {
          "/logs/verifier/reward.json": JSON.stringify({ reward: 1, tests_passed: 1 }),
          "/logs/verifier/test-stdout.txt": "all green\n",
        },
      });
      const outcome = await runNativeTrial({
        taskPath: taskDir,
        jobsPath: jobsDir,
        jobName: "solver",
        trialName: "t1",
        environment: "modal",
        agent: "oracle",
        extraAllowedHosts: ["gw.selfbench.dev"],
        env: {},
        taskEnvFactory: fake.factory,
      });
      expect(fake.starts).toHaveLength(1);
      expect(fake.starts[0]?.closed).toBe(true);
      expect(outcome.result.verifier_result).toEqual({ rewards: { reward: 1, tests_passed: 1 } });
      const diskResult = JSON.parse(
        await readFile(join(jobsDir, "solver", "t1", "result.json"), "utf8"),
      );
      expect(diskResult.verifier_result.rewards.reward).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["", { "agent.patch": "", "agent-base": "setup\nsnapshot\n" }],
    [", for an older task that saves only the patch", { "agent.patch": "diff" }],
  ])(
    "runNativeTrial with disableVerification + runNativeRegrade grades in isolated verifier env%s",
    async (_task, saved) => {
      const collected = Object.fromEntries(
        Object.entries(saved).map(([name, text]) => [`/opt/selfbench/${name}`, text]),
      );
      const root = await mkdtemp(join(tmpdir(), "sb-native-regrade-"));
      try {
        const taskDir = join(root, "task");
        const jobsDir = join(root, "jobs");
        await writeTask(taskDir, true);
        const config = join(taskDir, "task.toml");
        await Bun.write(
          config,
          `artifacts = ${JSON.stringify(Object.keys(collected))}\n${await readFile(config, "utf8")}`,
        );
        const solveFake = createFakeTaskEnv({ files: collected });
        const solved = await runNativeTrial({
          taskPath: taskDir,
          jobsPath: jobsDir,
          jobName: "solver",
          trialName: "t1",
          environment: "modal",
          agent: "nop",
          disableVerification: true,
          env: {},
          taskEnvFactory: solveFake.factory,
        });
        expect(solved.result.verifier_result).toBeNull();

        const gradeFake = createFakeTaskEnv({
          files: { "/logs/verifier/reward.txt": "1\n" },
        });
        const graded = await runNativeRegrade({
          sourcePath: solved.trialDir,
          taskPath: taskDir,
          trialsDir: join(root, "regrade"),
          trialName: "grade",
          environment: "modal",
          env: {},
          taskEnvFactory: gradeFake.factory,
        });
        expect(gradeFake.starts).toHaveLength(1);
        expect(gradeFake.starts[0]?.options.network).toEqual({ mode: "no-network" });
        expect(gradeFake.starts[0]?.uploads.some((u) => u.remoteDir === "/logs/artifacts")).toBe(
          true,
        );
        const files = gradeFake.starts[0]?.writes;
        for (const [path, text] of Object.entries(collected))
          expect(files?.get(path)?.toString()).toBe(text);
        expect(graded.result.verifier_result).toEqual({ rewards: { reward: 1 } });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("parseVerifierRewards rejects missing, empty, or non-finite rewards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-reward-"));
    try {
      await expect(parseVerifierRewards(dir)).rejects.toThrow("No reward file found");
      await Bun.write(join(dir, "reward.txt"), "NaN");
      await expect(parseVerifierRewards(dir)).rejects.toThrow("Failed to parse reward");
      await Bun.write(join(dir, "reward.txt"), "0.75\n");
      expect(await parseVerifierRewards(dir)).toEqual({ reward: 0.75 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("collectArtifacts refuses path-traversal artifact entries outside the trial directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-artifacts-"));
    try {
      const artifactsDir = join(dir, "artifacts");
      await mkdir(artifactsDir, { recursive: true });
      const fake = createFakeTaskEnv();
      const env = await fake.factory("modal").start({
        source: { contextDir: "/tmp", taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "public" },
        env: {},
      });
      await env.writeFile("/../../escaped.txt", "pwned");
      await env.writeFile("/opt/ok.txt", "safe");
      await collectArtifacts(env, ["/../../escaped.txt", "/opt/ok.txt"], artifactsDir);
      expect(await Bun.file(join(dir, "escaped.txt")).exists()).toBe(false);
      expect(await readFile(join(artifactsDir, "opt", "ok.txt"), "utf8")).toBe("safe");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
