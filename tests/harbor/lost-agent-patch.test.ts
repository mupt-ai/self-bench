import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeTrial } from "../../src/harnesses/native/trial-runner.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

/** Runs an agent past its time limit, in a sandbox that then does or doesn't still answer. */
async function timedOutTrial(after: "answers" | "throws" | "stopped") {
  const root = await mkdtemp(join(tmpdir(), "sb-lost-patch-"));
  try {
    const task = join(root, "task");
    await Bun.write(
      join(task, "task.toml"),
      `artifacts = ["/opt/selfbench/agent.patch"]
[agent]
timeout_sec = 1
[verifier]
environment_mode = "separate"
[[verifier.collect]]
command = "save-patch"
`,
    );
    await Bun.write(join(task, "instruction.md"), "Fix it.\n");
    await Bun.write(join(task, "environment", "Dockerfile"), "FROM ubuntu:24.04\n");
    await Bun.write(join(task, "tests", "Dockerfile"), "FROM ubuntu:24.04\n");
    await Bun.write(join(task, "tests", "test.sh"), "#!/bin/bash\n");
    let agentRan = false;
    const fake = createFakeTaskEnv({
      async onExec(command, _options, files) {
        if (command.includes("codex exec")) {
          await Bun.sleep(1100);
          agentRan = true;
          throw new Error("timed out");
        }
        if (agentRan && after === "throws") throw new Error("stream dropped");
        if (agentRan && after === "stopped") return { stdout: "", stderr: "", exitCode: 1 };
        if (command === "save-patch") files.set("/opt/selfbench/agent.patch", Buffer.from("diff"));
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const { result } = await runNativeTrial({
      taskPath: task,
      jobsPath: join(root, "jobs"),
      jobName: "solver",
      environment: "e2b",
      agent: "codex",
      model: "openai/test",
      disableVerification: true,
      env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gw.selfbench.dev/v1" },
      taskEnvFactory: fake.factory,
    });
    return result.exception_info;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each(["throws", "stopped"] as const)(
  "a trial whose sandbox died with the agent's changes fails instead of scoring 0 (%s)",
  async (after) => {
    expect(await timedOutTrial(after)).toMatchObject({
      exception_type: "Error",
      exception_message: "The sandbox stopped answering before the agent's changes were saved",
    });
  },
);

test("an agent stopped at its time limit is still scored on what it left", async () => {
  expect(await timedOutTrial("answers")).toMatchObject({ exception_type: "AgentTimeoutError" });
});
