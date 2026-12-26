import { expect, test } from "bun:test";
import { requestedVerification } from "../src/api/routes/verification-request.js";
import type { SelfBenchWorkerConfig } from "../src/contracts/config/index.js";
import type { RunRequest } from "../src/contracts/index.js";
import type { BillingStore } from "../src/db/billing.js";
import { withGenerationRuntime } from "../src/generation/pipeline/runtime.js";
import {
  generationEnvironment,
  saveGenerationRecords,
} from "../src/generation/settings/credentials.js";
import type { SandboxExecutor } from "../src/sandbox/index.js";
import { memoryVault } from "./support/evaluation-vault.js";

test("a sandbox-only docs check needs no author credential and cannot start an agent", async () => {
  const vault = memoryVault();
  const sandbox = await vault.credentials.create(
    1,
    { name: "Modal", kind: "modal", auth: "api-key", value: "secret", tokenId: "id" },
    {},
  );
  const request = { verificationOnly: true, sandbox: "modal", sandboxCredentialId: sandbox.id };
  const result = await requestedVerification({ vault }, { orgId: 1, repoId: 4 }, request);
  expect("generation" in result && result.generation?.verificationOnly).toBe(true);
  if (!("generation" in result) || !result.generation) throw new Error("missing generation");
  const reference = result.generation;
  await saveGenerationRecords(vault.records, "run-check", reference, undefined);
  const env = await generationEnvironment(vault, "run-check", reference, {
    OPENAI_API_KEY: "host",
    OPENROUTER_API_KEY: "host",
  });
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.OPENROUTER_API_KEY).toBeUndefined();
  expect(env.MODAL_TOKEN_SECRET).toBe("secret");
  await expect(
    withGenerationRuntime(
      {} as SelfBenchWorkerConfig,
      vault,
      { generation: reference } as RunRequest,
      "author",
      {} as SandboxExecutor,
      async () => undefined,
    ),
  ).rejects.toThrow("cannot start model agents");
  expect(await requestedVerification({ vault }, { orgId: 2, repoId: 4 }, request)).toMatchObject({
    status: 400,
  });
  expect(
    await requestedVerification(
      { vault },
      { orgId: 1, repoId: 4 },
      { ...request, modelAccess: "managed" },
    ),
  ).toMatchObject({ status: 400 });
});

test("managed sandbox verification retains billing enforcement", async () => {
  const vault = memoryVault();
  const before = { ...process.env };
  try {
    process.env.SELFBENCH_MANAGED_OFFERING = "true";
    process.env.SELFBENCH_MANAGED_E2B_API_KEY = "synthetic";
    delete process.env.SELFBENCH_MANAGED_OPENROUTER_API_KEY;
    const billing = {
      status: async () => ({
        configured: true,
        eligible: false,
        status: "none",
        cancelAtPeriodEnd: false,
      }),
    } as unknown as BillingStore;
    expect(
      await requestedVerification(
        { vault, billing },
        { orgId: 1, repoId: 4 },
        { verificationOnly: true, sandbox: "managed", sandboxCredentialId: "managed-sandbox" },
      ),
    ).toMatchObject({ status: 403, body: { code: "billing_required" } });
    expect(
      await requestedVerification(
        { vault },
        { orgId: 1, repoId: 4 },
        { verificationOnly: true, sandbox: "managed", sandboxCredentialId: "managed-sandbox" },
      ),
    ).toHaveProperty("generation.verificationOnly", true);
  } finally {
    for (const key of [
      "SELFBENCH_MANAGED_OFFERING",
      "SELFBENCH_MANAGED_E2B_API_KEY",
      "SELFBENCH_MANAGED_OPENROUTER_API_KEY",
    ]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test("Vercel docs checks carry only the deployment's digest-pinned runtime image", async () => {
  const vault = memoryVault();
  const sandbox = await vault.credentials.create(
    1,
    {
      name: "Vercel",
      kind: "vercel",
      auth: "api-key",
      value: "synthetic",
      teamId: "team_synthetic",
      projectId: "prj_synthetic",
    },
    {},
  );
  const sandboxImage = `registry.example/runtime@sha256:${"a".repeat(64)}`;
  const request = {
    verificationOnly: true,
    sandbox: "vercel",
    sandboxCredentialId: sandbox.id,
    sandboxImage,
  };
  expect(await requestedVerification({ vault }, { orgId: 1, repoId: 4 }, request)).toHaveProperty(
    "generation.settings.sandboxImage",
    sandboxImage,
  );
  expect(
    await requestedVerification(
      { vault },
      { orgId: 1, repoId: 4 },
      { ...request, sandboxImage: "registry.example/runtime:latest" },
    ),
  ).toMatchObject({ status: 400 });
  expect(
    await requestedVerification(
      { vault },
      { orgId: 1, repoId: 4 },
      { ...request, sandboxImage: undefined },
    ),
  ).toMatchObject({ status: 400 });
});
