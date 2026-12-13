import { expect, spyOn, test } from "bun:test";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "./support/harbor-registry.js";
import { testKey } from "./support/test-key.js";

/** A task graded by an LLM judge, as harveyai/lab's are: its verifier reads an Anthropic key. */
const judged = publishedTask(
  "law/memo",
  {
    "task.toml": harborTaskToml("law/memo").replace(
      "[verifier.env]\n",
      `[verifier.env]\nANTHROPIC_API_KEY = "\${ANTHROPIC_API_KEY}"\nJUDGE_CONCURRENCY = "\${JUDGE_CONCURRENCY:-8}"\n`,
    ),
  },
  "4".repeat(64),
);

test("a benchmark graded by an LLM judge runs with the judge credential the user picks", async () => {
  const harbor = fakeHarborRegistry({ "law/lab@latest": [judged] });
  const vault = memoryVault();
  const fixture = await evaluationServer(vault, { registryFetch: harbor.fetch });
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  try {
    const credential = async (kind: string) => {
      const response = await fixture.request(
        "/api/orgs/avyay/credentials",
        post({ name: kind, kind, value: testKey(kind) }),
      );
      expect(response.status).toBe(201);
      return (await response.json()).id as string;
    };
    expect((await fixture.request(fixture.benchmarks, post({ reference: "law/lab" }))).status).toBe(
      202,
    );
    // The Run page learns the tasks to pick from and which judge variables they read.
    const options = await (
      await fixture.request(`${fixture.benchmarks}/law/lab/evaluations/options`)
    ).json();
    expect(options).toEqual({
      tasks: [{ runId: `harbor:sha256:${judged.digest}`, taskId: "law/memo" }],
      judge: { variables: ["ANTHROPIC_API_KEY"], required: ["ANTHROPIC_API_KEY"] },
    });

    const openai = await credential("openai");
    const anthropic = await credential("anthropic");
    const selection = {
      models: [{ catalogId: "gpt-6-sol", credentialId: openai, harnesses: ["codex"] }],
      sandbox: "e2b",
      sandboxCredentialId: await credential("e2b"),
    };
    const path = `${fixture.benchmarks}/law/lab/evaluations/batches`;
    const refusal = async (body: object) => {
      const response = await fixture.request(path, post({ ...selection, ...body }));
      expect(response.status).toBe(400);
      return (await response.json()).error;
    };
    expect(await refusal({ id: crypto.randomUUID() })).toBe(
      "These tasks grade with an LLM judge: select a judge credential",
    );
    // A sandbox's key is no model credential, so it can't judge.
    expect(
      await refusal({ id: crypto.randomUUID(), judgeCredentialId: selection.sandboxCredentialId }),
    ).toBe(
      "The judge credential must be a Dari connection, or an API key for a model provider or a gateway",
    );
    expect(fixture.starts).toHaveLength(0);

    const accepted = await fixture.request(
      path,
      post({ ...selection, id: crypto.randomUUID(), judgeCredentialId: anthropic }),
    );
    expect(accepted.status).toBe(202);
    const input = fixture.starts[0];
    // The model under test keeps its own credential; the judge's is recorded beside it.
    expect(input?.credentials).toMatchObject({
      modelCredentialId: openai,
      judgeCredentialId: anthropic,
    });
    // The judge's credential can't be deleted while the batch has runs to start.
    const deletion = await fixture.request(
      `/api/orgs/avyay/credentials/${anthropic}/delete`,
      post({}),
    );
    expect(deletion.status).toBe(400);
    expect((await deletion.json()).error).toBe(
      "Credential is needed by an active or pending batch",
    );
    if (!input?.batchId) throw new Error("Expected a started batch");
    const batch = await vault.batches.find(input.batchId);
    if (!batch) throw new Error("Expected a saved batch");
    const run = initialEvaluation(input, "Test Model");
    await saveEvaluation(fixture.artifacts, { ...run, status: "running" });
    const activeDeletion = await fixture.request(
      `/api/orgs/avyay/credentials/${anthropic}/delete`,
      post({}),
    );
    expect(activeDeletion.status).toBe(400);
    expect(await activeDeletion.json()).toEqual({
      error: "Credential is needed by an active or pending batch",
    });
    await saveEvaluation(fixture.artifacts, { ...run, status: "completed" });
    // A credential reused across completed batches can be removed without a round trip per run.
    for (let index = 0; index < 128; index++) {
      const batchId = crypto.randomUUID();
      const historical = { ...input, id: crypto.randomUUID(), batchId };
      await vault.batches.insert({ ...batch, id: batchId, inputs: [historical] });
      await saveEvaluation(fixture.artifacts, {
        ...initialEvaluation(historical, "Test Model"),
        status: "completed",
      });
    }
    const reads = spyOn(fixture.db, "select");
    try {
      const removed = await fixture.request(
        `/api/orgs/avyay/credentials/${anthropic}/delete`,
        post({}),
      );
      expect(removed.status).toBe(200);
      expect(reads.mock.calls.length).toBeLessThan(12);
    } finally {
      reads.mockRestore();
    }
    const refreshed = await fixture.request("/api/orgs/avyay/credentials");
    expect(JSON.stringify(await refreshed.json())).not.toContain(anthropic);

    expect(input?.tasks[0]?.judge).toEqual({
      variables: ["ANTHROPIC_API_KEY"],
      required: ["ANTHROPIC_API_KEY"],
    });
  } finally {
    await fixture.close();
  }
});
