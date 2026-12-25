import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateEndpoint } from "../src/db/credential-endpoints.js";
import { credentialSchema } from "../src/db/credentials.js";
import type { RunBatchDraft } from "../src/evaluation/batches/create.js";
import { credentialExecution } from "../src/evaluation/execution.js";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";

const credentialsUrl = "/api/orgs/avyay/credentials";

const post = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });

test("catalog is populated without keys and only exposes supported provider families", async () => {
  const fixture = await evaluationServer(memoryVault());
  try {
    const response = await fixture.request(`${fixture.base}/catalog`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.models.length).toBeGreaterThan(4);
    expect(new Set(body.models.map((model: { provider: string }) => model.provider))).toEqual(
      new Set(["dari", "openai", "anthropic", "meta", "openrouter"]),
    );
    expect(body.sandboxes).not.toContain("docker");
    // What `catalog --harness` lists, and a condition's harnessOptions may set.
    expect(
      body.harnessOptions["claude-code"].map((option: { name: string }) => option.name),
    ).toContain("append_system_prompt");
    expect((await fixture.request(`${fixture.base}/catalog`, {}, null)).status).toBe(401);
    expect((await fixture.request(credentialsUrl, {}, 2)).status).toBe(404);
  } finally {
    await fixture.close();
  }
});

test("durable batch, scoped credentials, frozen tasks, partial dispatch and deletion protection", async () => {
  const records = memoryVault();
  const fixture = await evaluationServer(records);
  try {
    const create = async (kind: string, value: string) => {
      const response = await fixture.request(credentialsUrl, post({ name: kind, kind, value }));
      expect(response.status).toBe(201);
      const info = await response.json();
      expect(JSON.stringify(info)).not.toContain(value);
      return info.id as string;
    };
    const modelKey = await create("openai", "sk-model-secret-for-tests");
    const sandboxKey = await create("e2b", "sandbox-secret");
    const draft: RunBatchDraft = {
      id: crypto.randomUUID(),
      tasks: [{ runId: "run-one", taskId: "task-one" }],
      models: [
        {
          catalogId: "gpt-6-astra",
          credentialId: modelKey,
          harnesses: ["codex", "pi"],
          thinking: "xhigh",
        },
        { catalogId: "gpt-6-sol", credentialId: modelKey, harnesses: ["codex"] },
      ],
      sandbox: "e2b",
      sandboxCredentialId: sandboxKey,
    };
    const listed = await fixture.tasks.listForRepo(fixture.repo.id);
    const rows = listed.map((task) => task.id);
    await fixture.tasks.setLimits(fixture.repo.id, rows, { agentMinutes: 75, memoryMb: 16_384 });
    fixture.failStart(true);
    const saved = await fixture.request(`${fixture.base}/batches`, post(draft));
    expect(saved.status).toBe(202);
    expect((await saved.json()).submissionError).toBeDefined();
    const batches = await records.batches.listForScope({ repoId: fixture.repo.id });
    expect(batches).toHaveLength(1);
    const batch = batches[0];
    if (!batch) throw new Error("Missing batch");
    expect(batch.inputs[0]?.tasks).toEqual(batch.inputs[1]?.tasks);
    expect(batch.inputs[0]?.thinking).toBe("xhigh");
    // The task's limits are frozen with it; changing them later leaves this run alone.
    expect(batch.inputs.map((input) => input.agentMinutes)).toEqual([75, 75]);
    expect(batch.inputs[0]?.tasks[0]).toMatchObject({
      limits: { agentMinutes: 75, memoryMb: 16_384 },
      resources: { cpus: 4, memoryMb: 16_384 },
    });
    await fixture.tasks.setLimits(fixture.repo.id, rows, { agentMinutes: 20 });
    expect(JSON.stringify(batch)).not.toContain("model-secret");
    const deletion = await fixture.request(`${credentialsUrl}/${modelKey}/delete`, post({}));
    expect(deletion.status).toBe(400);
    expect((await fixture.request(`${fixture.base}/batches/${draft.id}`, {}, 2)).status).toBe(404);
    const otherRepo = fixture.base.replace("/repo/", "/other/");
    expect((await fixture.request(`${otherRepo}/batches/${draft.id}`)).status).toBe(404);
    fixture.failStart(false);
    await fixture.request(`${fixture.base}/batches/${draft.id}/resume`, post({}));
    expect(fixture.starts).toHaveLength(2);
    expect(fixture.starts.map((input) => input.id)).toEqual(batch.inputs.map((input) => input.id));
    expect(fixture.starts.map((input) => input.agentMinutes)).toEqual([75, 75]);
    const changed = await fixture.request(
      `${fixture.base}/batches`,
      post({ ...draft, sandbox: "modal" }),
    );
    expect(changed.status).toBe(400);
    const first = batch.inputs[0];
    if (!first) throw new Error("Missing input");
    const home = await mkdtemp(join(tmpdir(), "credential-execution-"));
    try {
      const execution = await credentialExecution(
        first,
        home,
        { PATH: "/bin", GITHUB_TOKEN: "host-secret", OPENAI_API_KEY: "unrelated-key" },
        records,
        "codex",
      );
      // The model key stays in the vault: the trial reaches it through the gateway.
      expect(execution.route).toBe("gateway");
      expect(execution.child.OPENAI_API_KEY).toBeUndefined();
      expect(JSON.stringify(execution)).not.toContain("model-secret");
      expect(execution.child.E2B_API_KEY).toBe("sandbox-secret");
      expect(execution.child.GITHUB_TOKEN).toBeUndefined();
      expect(execution.child.SELFBENCH_BAO_TOKEN).toBeUndefined();
      // A workflow started before batches were named still carries `comparisonId`.
      const { batchId, ...unnamed } = first;
      const legacy = { ...unnamed, comparisonId: batchId } as typeof first;
      expect(
        (await credentialExecution(legacy, home, { PATH: "/bin" }, records, "codex")).route,
      ).toBe("gateway");
      await expect(
        credentialExecution({ ...first, modelName: "openai/tampered" }, home, {}, records),
      ).rejects.toThrow("reserved batch");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    for (const input of batch.inputs) {
      const run = initialEvaluation(input, input.modelName);
      run.status = "completed";
      await saveEvaluation(fixture.artifacts, run);
    }
    expect((await fixture.request(`${credentialsUrl}/${modelKey}/delete`, post({}))).status).toBe(
      200,
    );
    await fixture.request(`${fixture.base}/batches/${draft.id}/resume`, post({}));
    expect(fixture.starts).toHaveLength(2);
  } finally {
    await fixture.close();
  }
});

test("a Vercel evaluation hands its trials the whole Vercel credential", async () => {
  const records = memoryVault();
  const fixture = await evaluationServer(records);
  const home = await mkdtemp(join(tmpdir(), "vercel-execution-"));
  try {
    const create = async (value: Record<string, string>) =>
      (await (await fixture.request(credentialsUrl, post(value))).json()).id as string;
    const modelKey = await create({
      name: "Model",
      kind: "openai",
      value: "sk-model-secret-for-tests",
    });
    const vercel = await create({
      name: "Vercel",
      kind: "vercel",
      value: "vercel-token",
      teamId: "team_eval",
      projectId: "prj_eval",
    });
    const draft: RunBatchDraft = {
      id: crypto.randomUUID(),
      tasks: [{ runId: "run-one", taskId: "task-one" }],
      models: [{ catalogId: "gpt-6-sol", credentialId: modelKey, harnesses: ["codex"] }],
      sandbox: "vercel",
      sandboxCredentialId: vercel,
    };
    expect((await fixture.request(`${fixture.base}/batches`, post(draft))).status).toBe(202);
    const input = fixture.starts[0];
    if (!input) throw new Error("Missing input");
    expect(input.sandbox).toBe("vercel");
    const execution = await credentialExecution(input, home, { PATH: "/bin" }, records, "codex");
    expect(execution.child).toMatchObject({
      VERCEL_TOKEN: "vercel-token",
      VERCEL_TEAM_ID: "team_eval",
      VERCEL_PROJECT_ID: "prj_eval",
    });
  } finally {
    await fixture.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("credential validation rejects auth mixing and unsafe custom endpoints", async () => {
  expect(
    credentialSchema.safeParse({
      name: "wrong",
      kind: "anthropic",
      auth: "codex-login",
      value: "{}",
    }).success,
  ).toBe(false);
  expect(
    credentialSchema.safeParse({ name: "wrong", kind: "modal", value: "secret" }).success,
  ).toBe(false);
  expect(() => validateEndpoint("http://127.0.0.1/v1", {})).toThrow("operator-approved");
  expect(() => validateEndpoint("https://api.example/v1", {})).toThrow("operator-approved");
  expect(
    validateEndpoint("https://api.example/v1/", {
      SELFBENCH_CUSTOM_MODEL_HOSTS: "api.example",
    }),
  ).toBe("https://api.example/v1");
  // A host allows HTTPS's own port; `host:port` (a LiteLLM proxy on 4000) allows that port alone.
  const hosts = { SELFBENCH_CUSTOM_MODEL_HOSTS: "api.example, LiteLLM.corp:4000" };
  expect(validateEndpoint("https://api.example:443/v1", hosts)).toBe("https://api.example/v1");
  expect(() => validateEndpoint("https://api.example:8443/v1", hosts)).toThrow("operator-approved");
  expect(validateEndpoint("https://litellm.corp:4000", hosts)).toBe("https://litellm.corp:4000");
  expect(() => validateEndpoint("https://litellm.corp/v1", hosts)).toThrow("operator-approved");
  expect(() => validateEndpoint("http://litellm.corp:4000", hosts)).toThrow("operator-approved");
});

test("a custom endpoint's headers are sealed with its key, never set SelfBench's own, and only custom endpoints take them", () => {
  const draft = { name: "LiteLLM", kind: "custom", value: "sk-litellm", endpoint: "https://x" };
  expect(
    credentialSchema.parse({ ...draft, headers: { " X-LiteLLM-Tags ": "selfbench" } }).headers,
  ).toEqual({ "x-litellm-tags": "selfbench" });
  expect(credentialSchema.parse({ ...draft, headers: {} }).headers).toBeUndefined();
  for (const headers of [
    { authorization: "Bearer other" },
    { Host: "evil.example" },
    { "x-tags": "a\r\nx-injected: 1" },
    { "bad name": "x" },
  ])
    expect(credentialSchema.safeParse({ ...draft, headers }).success).toBe(false);
  expect(
    credentialSchema.safeParse({
      ...draft,
      kind: "openai",
      endpoint: undefined,
      headers: { a: "b" },
    }).success,
  ).toBe(false);
});

test("the credentials API still takes an OpenRouter management key from older clients, and drops it", async () => {
  const records = memoryVault();
  const fixture = await evaluationServer(records);
  try {
    const response = await fixture.request(
      credentialsUrl,
      post({
        name: "OpenRouter",
        kind: "openrouter",
        value: "sk-or-inference-secret",
        managementKey: "management-secret",
      }),
    );
    expect(response.status).toBe(201);
    const saved = await response.json();
    expect(JSON.stringify(saved)).not.toContain("management-secret");
    expect(await records.credentials.secret(1, saved.id)).toEqual({
      value: "sk-or-inference-secret",
    });
  } finally {
    await fixture.close();
  }
});
