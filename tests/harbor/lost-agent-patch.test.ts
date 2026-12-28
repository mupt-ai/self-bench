import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTrialFailure } from "../../src/evaluation/failure-classifier.js";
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

const patch = "/opt/selfbench/agent.patch";
const base = "/opt/selfbench/agent-base";

async function collectTrial(
  mode: "missing" | "partial" | "dropped" | "broken" | "retry" | "deadline" | "truncated",
) {
  const root = await mkdtemp(join(tmpdir(), "sb-collect-"));
  try {
    const task = join(root, "task");
    await Bun.write(
      join(task, "task.toml"),
      `artifacts = ["${patch}", "${base}"]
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
    const fake = createFakeTaskEnv({
      onExec(command, _, files) {
        if (command !== "save-patch") return;
        if (mode === "dropped") throw new Error("fetch failed");
        if (mode === "deadline" || mode === "truncated") {
          if (mode === "truncated") {
            files.set(patch, Buffer.from("partial"));
            files.set(base, Buffer.from("setup\nsnapshot\n"));
          }
          return { stdout: "", stderr: "", exitCode: 124 };
        }
        if (mode === "broken") return { stdout: "", stderr: "git failed", exitCode: 1 };
        if (mode === "partial" || mode === "retry") files.set(patch, Buffer.from("diff"));
        if (mode === "retry") files.set(base, Buffer.from("setup\nsnapshot\n"));
      },
    });
    const driver = fake.factory("e2b");
    let reads = 0;
    const { result } = await runNativeTrial({
      taskPath: task,
      jobsPath: join(root, "jobs"),
      jobName: "solver",
      environment: "e2b",
      agent: "nop",
      disableVerification: true,
      env: {},
      taskEnvFactory: () => ({
        ...driver,
        async start(options) {
          const env = await driver.start(options);
          return {
            ...env,
            async readFile(path) {
              if (mode === "retry" && path === patch && ++reads === 1) return undefined;
              return env.readFile(path);
            },
          };
        },
      }),
    });
    expect(fake.starts[0]?.execs.filter((e) => e.command === "save-patch")).toHaveLength(1);
    return { error: result.exception_info, reads };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each(["missing", "partial", "dropped", "deadline"] as const)(
  "a responsive sandbox cannot turn lost outputs into a zero (%s)",
  async (mode) => {
    const { error } = await collectTrial(mode);
    expect(error).toMatchObject({
      exception_type: "Error",
      exception_message: expect.stringContaining(mode === "partial" ? "agent-base" : "agent.patch"),
    });
    const message = (error as { exception_message: string }).exception_message;
    expect(
      classifyTrialFailure({
        outcome: "failed",
        phase: "solve",
        solverStarted: true,
        error: message,
      }),
    ).toBe("task_failure");
  },
);

test("a timed-out collector can leave a truncated patch", async () => {
  expect((await collectTrial("truncated")).error).toMatchObject({
    exception_message: "Solver output collection was interrupted",
  });
});

test("retry a missing file read without rerunning collect commands", async () => {
  expect(await collectTrial("retry")).toEqual({ error: null, reads: 2 });
});

test("a collector exiting nonzero in a live sandbox still goes to grading", async () => {
  expect((await collectTrial("broken")).error).toBeNull();
});
