import { expect, test } from "bun:test";
import { withExecutionEnvironment } from "../src/contracts/config/execution-environment.js";
import { loadWorkerConfig } from "../src/contracts/config/index.js";
import { createActivities } from "../src/generation/pipeline/activities.js";
import { withGenerationRuntime } from "../src/generation/pipeline/runtime.js";
import { generationEnvironment } from "../src/generation/settings/credentials.js";
import { createSandboxExecutor } from "../src/sandbox/index.js";
import { sandboxDockerfileReference } from "../src/sandbox/runtime-dockerfile.js";
import { githubToken } from "../src/third_party/github/token.js";
import { fixture, ROOT } from "./support/batch-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";

async function configured() {
  const vault = memoryVault();
  const f = await fixture({ vault });
  const model = await vault.credentials.create(
    f.tenant.id,
    { name: "Model", kind: "openai", auth: "api-key", value: "batch-model-secret" },
    {},
  );
  const sandbox = await vault.credentials.create(
    f.tenant.id,
    {
      name: "Sandbox",
      kind: "modal",
      auth: "api-key",
      value: "batch-modal-secret",
      tokenId: "batch-token",
    },
    {},
  );
  const generation = {
    authorModel: "gpt-6-astra",
    verifierModel: "gpt-6-sol",
    reasoning: "low",
    modelAccess: "credential",
    sandbox: "modal",
    modelCredentialId: model.id,
    sandboxCredentialId: sandbox.id,
    harborEnvironment: "modal",
    harborCredentialId: sandbox.id,
  } as const;
  const post = (settings: unknown = generation) =>
    f.request(ROOT, {
      method: "POST",
      body: JSON.stringify({
        candidateCounts: { easy: 1, medium: 0, hard: 1 },
        generation: settings,
      }),
    });
  return { ...f, vault, generation, post };
}

test("batch settings reach discovery and candidate runtimes with saved organization credentials", async () => {
  const f = await configured();
  expect((await f.post()).status).toBe(202);
  const run = f.started[0];
  if (!run?.generation) throw new Error("missing configured run");
  expect(run).toMatchObject({
    authoring: { provider: "openai", model: "gpt-6-astra", reasoningEffort: "low" },
    version: {
      executionBackend: "modal",
      harborEnvironment: "modal",
      sandboxImage: sandboxDockerfileReference(),
    },
    generation: {
      ownerId: f.tenant.id,
      orgId: f.tenant.id,
      repoId: f.repo.id,
      settings: f.generation,
    },
  });
  expect(JSON.stringify(run)).not.toContain("batch-model-secret");
  expect(JSON.stringify(run)).not.toContain("batch-modal-secret");
  expect(JSON.stringify(run)).not.toContain("secret-token");
  const env = await generationEnvironment(f.vault, run.runId, run.generation, {});
  expect(env.OPENAI_API_KEY).toBe("batch-model-secret");
  expect(env.MODAL_TOKEN_SECRET).toBe("batch-modal-secret");
  // The hosted worker has no GitHub login; provenance and discovery use the submitter's token.
  expect(env.GH_TOKEN).toBe("secret-token");
  await withExecutionEnvironment(env, async () => expect(await githubToken()).toBe("secret-token"));
  const config = loadWorkerConfig({
    SELFBENCH_SANDBOX_SECRET: "s".repeat(32),
    SELFBENCH_SANDBOX_CALLBACK_URL: "https://selfbench.example",
  });
  const legacy = createSandboxExecutor(config.execution);
  for (const stage of ["author", "verifier"] as const) {
    await withGenerationRuntime(
      config,
      f.vault,
      run,
      stage,
      legacy,
      async (_sandbox, environment, configured) => {
        expect(environment).toBe("modal");
        expect(configured.authoring.model).toBe(stage === "author" ? "gpt-6-astra" : "gpt-6-sol");
        expect(configured.authoring.reasoningEffort).toBe("low");
      },
    );
  }
  // Discovery must resolve this run's credentials before touching any sandbox
  // or activity context.
  const activities = createActivities(config);
  await expect(
    activities.startDiscoveryShard({
      run,
      wave: 0,
      shardIndex: 0,
      shardCount: 1,
      targetCounts: run.candidateCounts,
      excludedSourcePrs: [],
    }),
  ).rejects.toThrow("credentials are not configured");
  // Docker runs every sandbox on the shared worker, so the site refuses it unless the
  // deployment opts in.
  const refused = await f.post(dockerGeneration(f.generation));
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe("Docker sandboxes are not enabled on this deployment.");
  expect(f.started).toHaveLength(1);
});

test("batch submission freezes compatible defaults and preserves an explicit verifier", async () => {
  const f = await configured();
  const { authorModel: _author, verifierModel, ...settings } = f.generation;
  expect((await f.post(settings)).status).toBe(202);
  expect((await f.post({ ...settings, verifierModel })).status).toBe(202);
  expect(f.started[0]?.generation).toMatchObject({
    settings: { authorModel: "openai/gpt-6.3-astra", verifierModel: "openai/gpt-6.3-astra" },
    routes: {
      author: {
        provider: "openai",
        model: "gpt-6.3-astra",
        piModels: { models: expect.any(String) },
      },
      verifier: { provider: "openai", model: "gpt-6.3-astra" },
    },
  });
  expect(f.started[1]?.generation?.routes?.verifier.model).toBe(verifierModel);
  expect((await f.post({ ...settings, verifierModel: "claude-fable-5-2" })).status).toBe(400);
  expect(f.started).toHaveLength(2);
});

/** Docker settings: the model credential alone, since Docker sandboxes take none. */
function dockerGeneration(generation: Awaited<ReturnType<typeof configured>>["generation"]) {
  const { sandboxCredentialId, harborEnvironment, harborCredentialId, ...rest } = generation;
  return { ...rest, sandbox: "docker" as const };
}

test("an opted-in deployment generates on its own Docker for both stages with no sandbox credential", async () => {
  const f = await configured();
  const previous = process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
  process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = "true";
  try {
    // Docker takes no sandbox or Harbor credential of its own.
    expect(
      (await f.post({ ...dockerGeneration(f.generation), harborEnvironment: "modal" })).status,
    ).toBe(400);
    expect((await f.post(dockerGeneration(f.generation))).status).toBe(202);
    const run = f.started[0];
    if (!run?.generation) throw new Error("missing Docker run");
    expect(run.version).toMatchObject({ executionBackend: "docker", harborEnvironment: "docker" });
    const worker = {
      SELFBENCH_ALLOW_DOCKER_SANDBOX: "true",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      MODAL_TOKEN_SECRET: "worker-modal-secret",
    };
    const env = await generationEnvironment(f.vault, run.runId, run.generation, worker);
    expect(env.OPENAI_API_KEY).toBe("batch-model-secret");
    expect(env.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
    expect(env.MODAL_TOKEN_SECRET).toBeUndefined();
    // A worker without the opt-in refuses the run the API accepted.
    await expect(generationEnvironment(f.vault, run.runId, run.generation, {})).rejects.toThrow(
      "Docker sandboxes are not enabled on this deployment.",
    );
  } finally {
    if (previous === undefined) delete process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
    else process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = previous;
  }
});

test("invalid, foreign and missing batch credentials fail before discovery or workflow start", async () => {
  const f = await configured();
  const foreign = await f.vault.credentials.create(
    f.tenant.id + 100,
    { name: "Foreign", kind: "openai", auth: "api-key", value: "foreign" },
    {},
  );
  for (const settings of [
    { ...f.generation, modelCredentialId: foreign.id },
    { ...f.generation, sandboxCredentialId: foreign.id },
    { ...f.generation, sandboxCredentialId: undefined },
    { ...f.generation, authorModel: "unsupported" },
    { ...f.generation, reasoning: "invalid" },
    { ...f.generation, sandbox: "unsupported" },
    { ...f.generation, modelCredentialId: "" },
  ])
    expect((await f.post(settings)).status).toBe(400);
  expect(f.github).toHaveLength(0);
  expect(f.started).toHaveLength(0);
  expect(await f.runs.runsFor(f.repo.id)).toHaveLength(0);
  const unavailable = await fixture();
  expect(
    (
      await unavailable.request(ROOT, {
        method: "POST",
        body: JSON.stringify({
          candidateCounts: { easy: 1, medium: 0, hard: 0 },
          generation: f.generation,
        }),
      })
    ).status,
  ).toBe(503);
  expect(unavailable.github).toHaveLength(0);
  expect(unavailable.started).toHaveLength(0);
  f.vault.records.write = async () => {
    throw new Error("storage unavailable");
  };
  expect((await f.post()).status).toBe(500);
  expect(f.started).toHaveLength(0);
}, 15_000);
