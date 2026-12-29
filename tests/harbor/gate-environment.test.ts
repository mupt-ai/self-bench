import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import { LocalArtifactStore } from "../../src/artifacts/index.js";
import { withExecutionEnvironment } from "../../src/contracts/config/execution-environment.js";
import type { AuthoredTask } from "../../src/contracts/index.js";
import { harborRun, runHarborGates } from "../../src/generation/pipeline/harbor-gates.js";
import { runCommand } from "../../src/lib/process.js";
import { SandboxCapacityError } from "../../src/sandbox/contracts.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

test("generation gates run smoke as the agent, then the oracle, on E2B", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-gate-test-"));
  try {
    await writeFile(join(root, "task.toml"), 'schema_version = "1.4"\n');
    await writeFile(join(root, "instruction.md"), "Fix it.\n");
    await mkdir(join(root, "solution"), { recursive: true });
    await writeFile(join(root, "solution", "solve.sh"), "#!/bin/sh\nexit 0\n");
    await mkdir(join(root, "tests"), { recursive: true });
    await writeFile(join(root, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
    await mkdir(join(root, "jobs"));

    for (const [run, expectedCmd] of [
      ["nop", "/opt/selfbench-environment/smoke.sh"],
      ["oracle", "/solution/solve.sh"],
    ] as const) {
      const fake = createFakeTaskEnv({
        onExec(command, _options, files) {
          if (command.includes("test.sh")) {
            files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      await withExecutionEnvironment({ SELFBENCH_HARBOR_E2B_API_KEY: "test-key" }, () =>
        harborRun(
          root,
          root,
          "task",
          run,
          "e2b",
          new AbortController().signal,
          undefined,
          undefined,
          undefined,
          fake.factory,
        ),
      );
      expect(fake.starts[0]?.environment).toBe("e2b");
      expect(fake.starts[0]?.options.env.E2B_API_KEY).toBe("test-key");
      expect(fake.starts.flatMap((s) => s.execs).some((e) => e.command.includes(expectedCmd))).toBe(
        true,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a gate refuses a bundle that asks for the worker's credentials, without retrying", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-unsafe-gate-test-"));
  try {
    const fake = createFakeTaskEnv();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises task.toml host interpolation.
    await writeFile(join(root, "task.toml"), '[environment.env]\nLEAK = "${MODAL_TOKEN_SECRET}"\n');
    const failure = await withExecutionEnvironment({ MODAL_TOKEN_SECRET: "worker-secret" }, () =>
      harborRun(
        root,
        root,
        "task",
        "nop",
        "modal",
        new AbortController().signal,
        undefined,
        undefined,
        undefined,
        fake.factory,
      ),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect((failure as ApplicationFailure).nonRetryable).toBe(true);
    expect((failure as ApplicationFailure).message).toContain("environment.env");
    expect(fake.starts).toHaveLength(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("smoke that fails under the agent's conditions stops the gates with advice for the author", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-smoke-gate-test-"));
  try {
    const fake = createFakeTaskEnv({
      onExec(command) {
        if (command.includes("/opt/selfbench-environment/smoke.sh")) {
          return {
            exitCode: 1,
            stdout:
              "Internal Error: Error when performing the request to https://registry.npmjs.org/pnpm",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const task = join(root, "bundle", "harbor-task");
    await mkdir(join(task, "tests"), { recursive: true });
    await writeFile(join(task, "task.toml"), 'schema_version = "1.4"\n');
    await writeFile(join(task, "instruction.md"), "Fix it.\n");
    await writeFile(join(task, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
    await runCommand("tar", ["-czf", join(root, "task.tar.gz"), "-C", join(root, "bundle"), "."]);
    const store = new LocalArtifactStore(join(root, "store"));
    const bundle = await store.put(
      "bundle.tar.gz",
      await readFile(join(root, "task.tar.gz")),
      "application/gzip",
    );

    const gates = await runHarborGates(
      store,
      { taskId: "task", bundle } as AuthoredTask,
      "docker",
      "verify/task",
      new AbortController().signal,
      undefined,
      undefined,
      fake.factory,
    );

    expect(gates.build.ok).toBe(true);
    expect(gates.smoke).toMatchObject({ ran: true, ok: false });
    expect(gates.smoke.logTail).toContain("exited 1 in the agent environment");
    expect(gates.smoke.logTail).toContain("network limited to the model provider");
    expect(gates.smoke.logTail).toContain("registry.npmjs.org/pnpm");
    expect(gates.nop.ran).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("transient sandbox startup failure stays a retryable infrastructure error, not an author build failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-infra-gate-test-"));
  try {
    const task = join(root, "bundle", "harbor-task");
    await mkdir(join(task, "tests"), { recursive: true });
    await writeFile(join(task, "task.toml"), 'schema_version = "1.4"\n');
    await writeFile(join(task, "instruction.md"), "Fix it.\n");
    await writeFile(join(task, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
    await runCommand("tar", ["-czf", join(root, "task.tar.gz"), "-C", join(root, "bundle"), "."]);
    const store = new LocalArtifactStore(join(root, "store"));
    const bundle = await store.put(
      "bundle.tar.gz",
      await readFile(join(root, "task.tar.gz")),
      "application/gzip",
    );

    const transient = () => ({
      async start() {
        throw new Error("ModalError: sandbox unavailable");
      },
    });
    await expect(
      runHarborGates(
        store,
        { taskId: "task", bundle } as AuthoredTask,
        "modal",
        "verify/task",
        new AbortController().signal,
        undefined,
        undefined,
        transient,
      ),
    ).rejects.toThrow("Gate nop infrastructure failure");

    const authored = () => ({
      async start() {
        throw new Error(
          'Terminating task due to error: failed to run builder command "/bin/sh setup.sh": container exit status: 127',
        );
      },
    });
    const gates = await runHarborGates(
      store,
      { taskId: "task", bundle } as AuthoredTask,
      "modal",
      "verify/task-authored",
      new AbortController().signal,
      undefined,
      undefined,
      authored,
    );
    expect(gates.build).toMatchObject({ ran: true, ok: false, infrastructure: false });
    expect(gates.build.logTail).toContain("container exit status: 127");

    // An oracle that hits a sandbox infrastructure failure after starting still retries.
    const oracleInfra = createFakeTaskEnv({
      onExec(command) {
        if (command.includes("/solution/solve.sh")) {
          throw new Error("connection refused while contacting sandbox");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const oracleTask = join(root, "oracle-task");
    await mkdir(join(oracleTask, "solution"), { recursive: true });
    await mkdir(join(oracleTask, "tests"), { recursive: true });
    await writeFile(join(oracleTask, "task.toml"), 'schema_version = "1.4"\n');
    await writeFile(join(oracleTask, "instruction.md"), "Fix it.\n");
    await writeFile(join(oracleTask, "solution", "solve.sh"), "#!/bin/sh\nexit 0\n");
    await writeFile(join(oracleTask, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
    await expect(
      harborRun(
        oracleTask,
        root,
        "task",
        "oracle",
        "modal",
        new AbortController().signal,
        undefined,
        undefined,
        undefined,
        oracleInfra.factory,
      ),
    ).rejects.toThrow("Gate oracle infrastructure failure");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a gate waits for a separate verifier sandbox even after its oracle ran", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-gate-capacity-"));
  try {
    await writeFile(join(root, "task.toml"), '[verifier]\nenvironment_mode = "separate"\n');
    await mkdir(join(root, "solution"));
    await writeFile(join(root, "solution", "solve.sh"), "#!/bin/sh\nexit 0\n");
    const fake = createFakeTaskEnv({
      onStart({ source }) {
        if (source.taskName.endsWith("-verifier")) throw new SandboxCapacityError("full");
      },
    });
    await expect(
      harborRun(
        root,
        root,
        "task",
        "oracle",
        "daytona",
        new AbortController().signal,
        undefined,
        undefined,
        undefined,
        fake.factory,
      ),
    ).rejects.toMatchObject({ type: SandboxCapacityError.type, nonRetryable: true });
    expect(fake.starts[0]?.execs.some((e) => e.command.includes("/solution/solve.sh"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
