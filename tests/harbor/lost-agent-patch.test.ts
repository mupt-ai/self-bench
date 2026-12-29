import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTrialFailure } from "../../src/evaluation/failure-classifier.js";
import { collectArtifacts, saveAgentWork } from "../../src/harnesses/native/agent-work.js";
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
      exception_message:
        after === "throws"
          ? "Solver output collection was interrupted"
          : "The sandbox stopped answering before the agent's changes were saved",
    });
  },
);

test("an agent stopped at its time limit is still scored on what it left", async () => {
  expect(await timedOutTrial("answers")).toMatchObject({ exception_type: "AgentTimeoutError" });
});

const patch = "/opt/selfbench/agent.patch";
const base = "/opt/selfbench/agent-base";

async function collect(exitCode: number, files: Record<string, string>, dropFirstRead = false) {
  const root = await mkdtemp(join(tmpdir(), "sb-collect-"));
  try {
    const fake = createFakeTaskEnv({
      files,
      onExec(command) {
        if (command === "save-patch") return { stdout: "", stderr: "", exitCode };
      },
    });
    const env = await fake.factory("e2b").start({
      source: { contextDir: root, taskName: "t", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "no-network" },
      env: {},
    });
    const read = env.readFile;
    env.readFile = async (path) => {
      if (!dropFirstRead) return read(path);
      dropFirstRead = false;
      return undefined;
    };
    const error = await saveAgentWork(env, [patch, base], {
      agentDir: join(root, "agent"),
      artifactsDir: root,
      collect: [{ command: "save-patch", timeoutSec: 1 }],
      onLog: () => {},
    });
    expect(fake.starts[0]?.execs.filter((e) => e.command === "save-patch")).toHaveLength(1);
    return error;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("missing files fail only the affected trial", async () => {
  const error = (await collect(0, {})) ?? "";
  expect(error).toContain(patch);
  expect(await collect(0, { [patch]: "diff" })).toContain(base);
  expect(
    classifyTrialFailure({ outcome: "failed", phase: "solve", solverStarted: true, error }),
  ).toBe("task_failure");
});

test("a collector deadline can leave a missing or truncated patch", async () => {
  expect(await collect(124, {})).toContain("interrupted");
  expect(await collect(124, { [patch]: "partial", [base]: "tree" })).toContain("interrupted");
});

test("retry a missing file read without rerunning collect commands", async () => {
  expect(await collect(0, { [patch]: "diff", [base]: "tree" }, true)).toBeUndefined();
});

test("a transfer that keeps failing is not reported as a file the agent left out", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-transfer-"));
  try {
    const env = await createFakeTaskEnv()
      .factory("e2b")
      .start({
        source: { contextDir: root, taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "no-network" },
        env: {},
      });
    env.readFile = async () => {
      throw new Error("fetch failed");
    };
    expect(
      await saveAgentWork(env, [patch], {
        agentDir: join(root, "agent"),
        artifactsDir: root,
        collect: [],
        onLog: () => {},
      }),
    ).toBe("Could not save the solver archive");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("a collector exiting nonzero in a live sandbox still goes to grading", async () => {
  expect(await collect(1, {})).toBeUndefined();
});

test("a missing verifier input does not discard later files or the manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-manifest-"));
  try {
    const env = await createFakeTaskEnv({ files: { [base]: "tree" } })
      .factory("e2b")
      .start({
        source: { contextDir: root, taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "no-network" },
        env: {},
      });
    expect(await collectArtifacts(env, [patch, base], root)).toBe(patch);
    expect(await Bun.file(join(root, base)).text()).toBe("tree");
    expect(await Bun.file(join(root, "manifest.json")).json()).toEqual([
      { path: base, host_path: base.slice(1) },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
