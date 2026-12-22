import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityFailure, ApplicationFailure, RetryState } from "@temporalio/common";
import { CancelledFailure } from "@temporalio/workflow";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { prepareTaskImages } from "../src/evaluation/prepare.js";
import { trialInput } from "../src/evaluation/trials/input.js";
import { TASK_IMAGES_FAILED, taskImagesFailed } from "../src/evaluation/trials/refusal.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { runCommand } from "../src/lib/process.js";
import { runTrial, taskImagesReady } from "../src/workflows/evaluation/guarded-run.js";
import { credentialedInput, evaluationInput } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "evaluation-prepare-"));
  directories.push(directory);
  return directory;
}

/** Two tasks, two harnesses each: trials 0 and 1 run task one, trials 2 and 3 task two. */
function twoTasks(sandbox: EvaluationInput["sandbox"]): EvaluationInput {
  const input = evaluationInput();
  input.sandbox = sandbox;
  input.harnesses = ["codex", "pi"];
  input.tasks.push({ runId: "run-one", taskId: "task-two", bundleKey: "tasks/two.tar.gz" });
  return input;
}

test("each task's images are built once, before any of its trials, and a failed build is not fatal", async () => {
  const input = twoTasks("modal");
  const builds: string[] = [];
  let finish = () => {};
  const firstBuild = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const ready = taskImagesReady(input, {
    prepareTaskImages: async (single) => {
      builds.push(single.tasks.map((task) => task.taskId).join());
      if (builds.length === 1) await firstBuild;
      else throw new Error("Modal is unavailable");
      return "";
    },
  });

  let started = false;
  const trials = [ready(0), ready(1)].map((wait) => wait.then(() => (started = true)));
  await Promise.resolve();
  expect(started).toBe(false);
  finish();
  await Promise.all(trials);
  await Promise.all([ready(2), ready(3)]);

  expect(builds).toEqual(["task-one", "task-two"]);
});

test("a cancelled build stops the task's trials, and backends without a shared image cache skip it", async () => {
  const cancelled = taskImagesReady(twoTasks("e2b"), {
    prepareTaskImages: async () => {
      throw new CancelledFailure("evaluation cancelled");
    },
  });
  await expect(cancelled(0)).rejects.toBeInstanceOf(CancelledFailure);

  const docker = taskImagesReady(twoTasks("docker"), {
    prepareTaskImages: async () => {
      throw new Error("never built");
    },
  });
  await docker(0);
});

test("an image the provider could not build fails the task's trials with why, before they start", async () => {
  const why = "The verifier image: E2B could not make it into template t__env: provisioning failed";
  const ready = taskImagesReady(twoTasks("e2b"), {
    prepareTaskImages: async () => {
      // As Temporal hands the workflow an activity's non-retryable failure.
      throw new ActivityFailure(
        "failed",
        "prepareTaskImages",
        "1",
        RetryState.NON_RETRYABLE_FAILURE,
        "w",
        taskImagesFailed(why),
      );
    },
  });
  const failure = await ready(0).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApplicationFailure);
  expect((failure as ApplicationFailure).type).toBe(TASK_IMAGES_FAILED);
  const failed: [number, string | undefined][] = [];
  await runTrial(
    twoTasks("e2b"),
    0,
    { runSolverTrial: () => ready(0) },
    { failSolverTrial: async (_input, index, error) => void failed.push([index, error]) },
  );
  expect(failed).toEqual([[0, why]]);
});

test("the build runs natively through the provider driver with the evaluation's sandbox credentials", async () => {
  const root = await temporary();
  const task = join(root, "task", "harbor-task");
  await mkdir(join(task, "tests"), { recursive: true });
  await writeFile(
    join(task, "task.toml"),
    'schema_version = "1.4"\n[verifier]\nenvironment_mode = "separate"\n',
  );
  await writeFile(join(task, "tests", "Dockerfile"), "FROM ubuntu:24.04\n");
  await runCommand("tar", ["-czf", join(root, "task.tar.gz"), "-C", join(root, "task"), "."]);
  const store = new LocalArtifactStore(join(root, "store"));
  await store.put(
    "tasks/task.tar.gz",
    await readFile(join(root, "task.tar.gz")),
    "application/gzip",
  );
  const vault = memoryVault();
  const input = await credentialedInput(vault, (value) => {
    value.sandbox = "modal";
    value.credentials = {
      ...(value.credentials ?? { modelCredentialId: "", provider: "openai" }),
      sandboxCredentialId: "managed-sandbox",
    };
  });
  const ok = createFakeTaskEnv({
    onPrepare: (source) =>
      source.taskName.endsWith("-verifier")
        ? { status: "built", detail: "im-Verifier1" }
        : { status: "built", detail: "im-Agent1" },
  });

  const outcome = await prepareTaskImages(store, trialInput(input, 0), {
    taskEnvFactory: ok.factory,
    vault,
    env: {
      SELFBENCH_MANAGED_OFFERING: "true",
      SELFBENCH_MANAGED_MODAL_TOKEN_ID: "modal-id",
      SELFBENCH_MANAGED_MODAL_TOKEN_SECRET: "modal-secret",
    },
  });

  expect(outcome).toBe("agent built im-Agent1\nverifier built im-Verifier1");
  expect(ok.prepares[0]?.environment).toBe("modal");
  expect(ok.prepares[0]?.env.MODAL_TOKEN_SECRET).toBe("modal-secret");

  // An image E2B could not make a template of fails the build, with why.
  const failing = createFakeTaskEnv({
    onPrepare: (source) =>
      source.taskName.endsWith("-verifier")
        ? { status: "failed", detail: "E2B could not make it" }
        : { status: "exists", detail: "a__env" },
  });
  const refused = await prepareTaskImages(store, trialInput(input, 0), {
    taskEnvFactory: failing.factory,
    vault,
    env: {
      SELFBENCH_MANAGED_OFFERING: "true",
      SELFBENCH_MANAGED_MODAL_TOKEN_ID: "m",
      SELFBENCH_MANAGED_MODAL_TOKEN_SECRET: "s",
    },
  }).catch((error: unknown) => error);
  expect(refused).toMatchObject({
    type: TASK_IMAGES_FAILED,
    nonRetryable: true,
    message: "The verifier image: E2B could not make it",
  });
});

test("a task over the sandbox credential's resource limits builds nothing and fails its trials", async () => {
  const root = await temporary();
  const task = join(root, "task", "harbor-task");
  await mkdir(task, { recursive: true });
  await writeFile(
    join(task, "task.toml"),
    'schema_version = "1.4"\n[environment]\ncpus = 16\nmemory_mb = 4096\n',
  );
  await runCommand("tar", ["-czf", join(root, "task.tar.gz"), "-C", join(root, "task"), "."]);
  const store = new LocalArtifactStore(join(root, "store"));
  await store.put(
    "tasks/task.tar.gz",
    await readFile(join(root, "task.tar.gz")),
    "application/gzip",
  );
  const vault = memoryVault();
  const input = await credentialedInput(vault);
  await vault.credentials.setResourceLimits(1, input.credentials?.sandboxCredentialId ?? "", {
    cpus: 8,
  });
  const fake = createFakeTaskEnv({ onPrepare: () => ({ status: "built", detail: "never" }) });
  const refused = await prepareTaskImages(store, trialInput(input, 0), {
    taskEnvFactory: fake.factory,
    vault,
    env: {},
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ApplicationFailure);
  expect((refused as ApplicationFailure).type).toBe(TASK_IMAGES_FAILED);
  expect((refused as ApplicationFailure).message).toBe(
    "This task asks for 16 CPUs; the limit is 8 (the sandbox credential's limits)",
  );
  expect(fake.prepares).toEqual([]);
});
