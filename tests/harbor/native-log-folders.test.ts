import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeTrial } from "../../src/harnesses/native/trial-runner.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

test.each([
  ["codex", "codex exec"],
  ["claude-code", "claude --verbose"],
])("%s can write its logs when the task runs it as a user other than root", async (agent, run) => {
  const root = await mkdtemp(join(tmpdir(), "sb-log-folders-"));
  try {
    const task = join(root, "task");
    await Bun.write(
      join(task, "task.toml"),
      'version = "1.0"\n[agent]\ntimeout_sec = 60\nuser = "agent"\n',
    );
    await Bun.write(join(task, "instruction.md"), "Fix it.\n");
    await Bun.write(join(task, "environment", "Dockerfile"), "FROM ubuntu:24.04\nUSER agent\n");
    await Bun.write(join(task, "tests", "test.sh"), "#!/bin/bash\n");
    let writable = false;
    const fake = createFakeTaskEnv({
      files: { "/logs/verifier/reward.txt": "1\n" },
      onExec(command, { user }) {
        if (user === "root" && /chmod 777 .*\/logs\/agent/.test(command)) writable = true;
        else if (user !== "root" && command.includes("/logs/agent") && !writable)
          return { stdout: "", stderr: "mkdir: cannot create directory '/logs'", exitCode: 1 };
        return undefined;
      },
    });
    const { result } = await runNativeTrial({
      taskPath: task,
      jobsPath: join(root, "jobs"),
      jobName: "solver",
      environment: "e2b",
      agent,
      model: "openai/test",
      env: { OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" },
      taskEnvFactory: fake.factory,
    });
    expect(result.exception_info).toBeNull();
    const ran = fake.starts[0]?.execs.filter((exec) => exec.command.includes(run));
    expect(ran?.map((exec) => exec.options.user)).toEqual(["agent"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
