import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../../src/artifacts/index.js";
import type { AuthoredTask } from "../../src/contracts/index.js";
import type { TaskImageBuilder } from "../../src/generation/images/builder.js";
import { runHarborGates } from "../../src/generation/pipeline/harbor-gates.js";
import { AgentTimeoutError } from "../../src/harnesses/native/trial-runner.js";
import type { TaskEnvFactory } from "../../src/sandbox/task-env/types.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";
import { gzippedTar } from "../support/tar.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const images = {
  agent: `localhost:5000/tasks/run/cand/agent@sha256:${"a".repeat(64)}`,
  verifier: `localhost:5000/tasks/run/cand/verifier@sha256:${"b".repeat(64)}`,
};

interface GateFakeOptions {
  failStart?: boolean;
  failOracleStart?: boolean;
  failOracle?: boolean;
}

function gateTaskEnv(opts: GateFakeOptions = {}) {
  const runs: Array<{ phase: "nop" | "oracle"; images: string[] }> = [];
  let currentPhase: "nop" | "oracle" = "nop";
  let currentImages: string[] = [];
  let runCount = 0;

  const base = createFakeTaskEnv({
    onExec(command, _options, files) {
      if (command.includes("/solution/solve.sh")) {
        currentPhase = "oracle";
        if (opts.failOracle) throw new AgentTimeoutError("oracle timed out");
      }
      if (command.includes("/opt/selfbench-environment/smoke.sh")) {
        currentPhase = "nop";
      }
      if (command.includes("test.sh")) {
        const rewards =
          currentPhase === "oracle"
            ? {
                patch_applied: 1,
                setup_completed: 1,
                fail_to_pass: 1,
                pass_to_pass: 1,
                deterministic: 1,
              }
            : { patch_applied: 1, setup_completed: 1, fail_to_pass: 0, pass_to_pass: 1 };
        files.set("/logs/verifier/reward.json", Buffer.from(JSON.stringify(rewards)));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  let startCalls = 0;
  const factory: TaskEnvFactory = (environment) => {
    const driver = base.factory(environment);
    return {
      ...driver,
      async start(startOptions) {
        startCalls += 1;
        const img = startOptions.source.dockerImage;
        const isNewTrial = img === images.agent || img !== images.verifier;
        if (isNewTrial) {
          runCount += 1;
          currentImages = [];
          runs.push({ phase: runCount === 1 ? "nop" : "oracle", images: currentImages });
        }
        if (img) currentImages.push(img);
        if (opts.failStart) {
          const err = new Error("manifest unknown");
          err.name = "RuntimeError";
          throw err;
        }
        if (opts.failOracleStart && runCount >= 2) {
          const err = new Error("manifest unknown");
          err.name = "RuntimeError";
          throw err;
        }
        return await driver.start(startOptions);
      },
    };
  };

  return { factory, runs, getStartCalls: () => startCalls };
}

async function attempt() {
  const root = await mkdtemp(join(tmpdir(), "selfbench-image-gates-"));
  roots.push(root);
  const store = new LocalArtifactStore(join(root, "store"));
  const gate = await store.put(
    "runs/run/verify/cand/compile/attempt-1/gate-task.tar.gz",
    await gzippedTar({
      "harbor-task/task.toml": 'schema_version = "1.4"\n[verifier.environment]\ncpus = 1\n',
      "harbor-task/instruction.md": "Fix it.\n",
      "harbor-task/environment/Dockerfile": "FROM busybox\n",
      "harbor-task/solution/solve.sh": "#!/bin/sh\nexit 0\n",
      "harbor-task/tests/Dockerfile": "FROM busybox\n",
      "harbor-task/tests/test.sh": "#!/bin/sh\nexit 0\n",
    }),
    "application/gzip",
  );
  const build = { runId: "run", candidateId: "cand", gate, snapshot: gate, prefix: "p" };
  const task = { taskId: "task", bundle: gate } as AuthoredTask;
  return { root, store, build, task };
}

test("both gate runs start from the images the build gate built", async () => {
  const { store, build, task } = await attempt();
  const builder: TaskImageBuilder = { build: async () => ({ images }) };
  const fake = gateTaskEnv();
  const gates = await runHarborGates(
    store,
    task,
    "docker",
    "verify/task",
    new AbortController().signal,
    { builder, build, serving: { env: {} } },
    undefined,
    fake.factory,
  );
  expect(gates).toMatchObject({
    build: { ok: true },
    nop: { ok: true },
    oracle: { ok: true },
    images,
  });
  expect(fake.runs).toHaveLength(2);
  for (const recorded of fake.runs) {
    expect(recorded.images).toEqual([images.agent, images.verifier]);
  }
});

test("a failed build is the author's build gate, and no gate run starts", async () => {
  const { store, build, task } = await attempt();
  const builder: TaskImageBuilder = {
    build: async () => ({ failure: "--- agent image build ---\nsetup.sh: pnpm: not found" }),
  };
  const fake = gateTaskEnv();
  const gates = await runHarborGates(
    store,
    task,
    "docker",
    "verify/task",
    new AbortController().signal,
    { builder, build, serving: { env: {} } },
    undefined,
    fake.factory,
  );
  expect(gates.build).toMatchObject({ ran: true, ok: false, infrastructure: false });
  expect(gates.build.logTail).toContain("pnpm: not found");
  expect(gates.smoke.ran).toBe(false);
  expect(gates).not.toHaveProperty("images");
  expect(fake.runs).toHaveLength(0);
});

test("a trial that cannot start from built images is retried, not charged to the author", async () => {
  const { store, build, task } = await attempt();
  const builder: TaskImageBuilder = { build: async () => ({ images }) };
  const fake = gateTaskEnv({ failStart: true });
  await expect(
    runHarborGates(
      store,
      task,
      "docker",
      "verify/task",
      new AbortController().signal,
      { builder, build, serving: { env: {} } },
      undefined,
      fake.factory,
    ),
  ).rejects.toThrow("could not start task from its images: RuntimeError: manifest unknown");
});

test("an oracle trial that cannot start from built images is retried, not charged to the author", async () => {
  const { store, build, task } = await attempt();
  const builder: TaskImageBuilder = { build: async () => ({ images }) };
  const fake = gateTaskEnv({ failOracleStart: true });
  await expect(
    runHarborGates(
      store,
      task,
      "docker",
      "verify/task",
      new AbortController().signal,
      { builder, build, serving: { env: {} } },
      undefined,
      fake.factory,
    ),
  ).rejects.toThrow("oracle could not start task from its images: RuntimeError: manifest unknown");
});

test("an oracle that started and failed is still the author's oracle gate", async () => {
  const { store, build, task } = await attempt();
  const builder: TaskImageBuilder = { build: async () => ({ images }) };
  const fake = gateTaskEnv({ failOracle: true });
  const gates = await runHarborGates(
    store,
    task,
    "docker",
    "verify/task",
    new AbortController().signal,
    { builder, build, serving: { env: {} } },
    undefined,
    fake.factory,
  );
  expect(gates.oracle).toMatchObject({ ran: true, ok: false });
  expect(gates).not.toHaveProperty("images");
});

test("sharedBase mode builds one base image, injects smoke dir, and skips cached build/nop/oracle", async () => {
  const { store, build, task } = await attempt();
  const baseImage = `localhost:5000/tasks/run/cand/base@sha256:${"9".repeat(64)}`;
  let baseBuilds = 0;
  const builder: TaskImageBuilder = {
    build: async () => {
      throw new Error("full build should not run in sharedBase mode");
    },
    buildBase: async () => {
      baseBuilds += 1;
      return { image: baseImage };
    },
  };
  const fake = gateTaskEnv();
  // Turn 1: builds one base image and runs both nop and oracle against it.
  const first = await runHarborGates(
    store,
    task,
    "docker",
    "verify/t1",
    new AbortController().signal,
    { builder, build, serving: { env: {} }, sharedBase: true },
    undefined,
    fake.factory,
  );
  expect(baseBuilds).toBe(1);
  expect(first).toMatchObject({
    build: { ok: true },
    smoke: { ok: true },
    nop: { ok: true },
    oracle: { ok: true },
    baseImage,
  });
  expect(first).not.toHaveProperty("images");
  expect(fake.runs).toHaveLength(2);
  for (const recorded of fake.runs) {
    // sharedBase reuses the single base image (no separate verifier container start).
    expect(recorded.images).toEqual([baseImage]);
  }

  // Turn 2 (gold.patch-only edit): reuses baseImage and cached nop, running ONLY oracle.
  const second = await runHarborGates(
    store,
    task,
    "docker",
    "verify/t2",
    new AbortController().signal,
    { builder, build, serving: { env: {} }, sharedBase: true, cachedBaseImage: baseImage },
    { nop: { build: first.build, smoke: first.smoke, nop: first.nop } },
    fake.factory,
  );
  expect(baseBuilds).toBe(1);
  expect(second).toMatchObject({ nop: { ok: true }, oracle: { ok: true }, baseImage });
  expect(fake.runs).toHaveLength(3);

  // Round 2 (instruction.md-only edit): reuses baseImage, nop, and oracle — zero gate runs!
  const third = await runHarborGates(
    store,
    task,
    "docker",
    "verify/r2",
    new AbortController().signal,
    { builder, build, serving: { env: {} }, sharedBase: true, cachedBaseImage: baseImage },
    { nop: { build: first.build, smoke: first.smoke, nop: first.nop }, oracle: first.oracle },
    fake.factory,
  );
  expect(baseBuilds).toBe(1);
  expect(third).toMatchObject({
    build: { ok: true },
    smoke: { ok: true },
    nop: { ok: true },
    oracle: { ok: true },
    baseImage,
  });
  expect(fake.runs).toHaveLength(3);
});
