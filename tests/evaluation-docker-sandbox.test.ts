import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/contracts/config/index.js";
import { credentialExecution } from "../src/evaluation/execution.js";
import { dockerSandboxAllowed } from "../src/sandbox/local-docker.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";

const post = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });
// Managed models only, so the sandbox is the one choice under test.
const managedModels = {
  ...evaluationEnv,
  SELFBENCH_MANAGED_OFFERING: "true",
  SELFBENCH_MANAGED_OPENROUTER_API_KEY: "managed-model-secret",
};
const dockerBatch = () => ({
  id: crypto.randomUUID(),
  tasks: [{ runId: "run-one", taskId: "task-one" }],
  models: [{ catalogId: "gpt-6-sol", credentialId: "managed-model", harnesses: ["pi"] }],
  sandbox: "docker",
  sandboxCredentialId: "local-docker",
});

test("SELFBENCH_ALLOW_DOCKER_SANDBOX is off unless set to true, and a typo fails at startup", () => {
  expect(dockerSandboxAllowed({})).toBe(false);
  expect(dockerSandboxAllowed({ SELFBENCH_ALLOW_DOCKER_SANDBOX: "false" })).toBe(false);
  expect(dockerSandboxAllowed({ SELFBENCH_ALLOW_DOCKER_SANDBOX: " true " })).toBe(true);
  expect(() => loadConfig({ SELFBENCH_ALLOW_DOCKER_SANDBOX: "yes" })).toThrow(
    'SELFBENCH_ALLOW_DOCKER_SANDBOX must be "true" or "false"',
  );
});

test("without the opt-in the catalog offers no Docker and a Docker batch is refused", async () => {
  const fixture = await evaluationServer(memoryVault(), {}, managedModels);
  try {
    const catalog = await (await fixture.request(`${fixture.base}/catalog`)).json();
    expect(catalog.sandboxes).not.toContain("docker");
    const result = await fixture.request(`${fixture.base}/batches`, post(dockerBatch()));
    expect(result.status).toBe(400);
    expect((await result.json()).error).toBe(
      "Docker sandboxes are not enabled on this deployment.",
    );
    expect(fixture.starts).toHaveLength(0);
  } finally {
    await fixture.close();
  }
});

test("with the opt-in a batch runs on the worker's Docker with no sandbox credential", async () => {
  const records = memoryVault();
  const env = { ...managedModels, SELFBENCH_ALLOW_DOCKER_SANDBOX: "true" };
  const fixture = await evaluationServer(records, {}, env);
  const home = await mkdtemp(join(tmpdir(), "docker-evaluation-"));
  try {
    const catalog = await (await fixture.request(`${fixture.base}/catalog`)).json();
    expect(catalog.sandboxes[0]).toBe("docker");
    // Docker names the local sandbox and nothing else; a provider's sentinel or id is refused.
    for (const sandboxCredentialId of ["managed-sandbox", crypto.randomUUID()]) {
      const refused = await fixture.request(
        `${fixture.base}/batches`,
        post({ ...dockerBatch(), sandboxCredentialId }),
      );
      expect(refused.status).toBe(400);
    }
    expect((await fixture.request(`${fixture.base}/batches`, post(dockerBatch()))).status).toBe(
      202,
    );
    const input = fixture.starts[0];
    if (!input) throw new Error("Missing Docker evaluation input");
    expect(input.sandbox).toBe("docker");
    expect(input.credentials?.sandboxCredentialId).toBe("local-docker");
    const worker = {
      ...env,
      DOCKER_HOST: "unix:///var/run/docker.sock",
      HOME: "/home/worker",
      MODAL_TOKEN_SECRET: "worker-modal-secret",
    };
    const execution = await credentialExecution(input, home, worker, records, "pi");
    // Harbor reaches the worker's daemon, and none of the worker's provider credentials.
    expect(execution.child.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
    // The trial's own HOME must not hide the worker's Docker contexts and registry logins.
    expect(execution.child.DOCKER_CONFIG).toBe("/home/worker/.docker");
    expect(JSON.stringify(execution.child)).not.toContain("worker-modal-secret");
    expect(execution.secrets).toEqual([]);
    // A worker without the opt-in refuses the trial even though the API saved it.
    await expect(credentialExecution(input, home, managedModels, records, "pi")).rejects.toThrow(
      "Docker sandboxes are not enabled on this worker",
    );
  } finally {
    await fixture.close();
    await rm(home, { recursive: true, force: true });
  }
});
