import { expect, test } from "bun:test";
import type { ScenarioCandidate } from "../../src/contracts/index.js";
import { createTaskStore } from "../../src/db/tasks.js";
import { packDocs } from "../../src/lib/docs-archive.js";
import { sha256 } from "../../src/lib/hash.js";
import { memoryVault } from "../support/evaluation-vault.js";
import { prFixture, REPO } from "../support/pr-fixture.js";
import { submission } from "../support/submission-fixture.js";
import { gzippedTar } from "../support/tar.js";

test("docs API connects a scenario to the backing dataset and reuses the selected build", async () => {
  const vault = memoryVault();
  const { site, headers, started, artifacts } = await prFixture({ vault });
  try {
    const post = (path: string, body: unknown) =>
      site.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const model = await vault.credentials.create(
      2,
      { name: "Test", kind: "openai", auth: "api-key", value: "model-test" },
      {},
    );
    const sandbox = await vault.credentials.create(
      2,
      { name: "Test", kind: "modal", auth: "api-key", value: "test", tokenId: "fixture" },
      {},
    );
    const bytes = await packDocs(new Map([["README.md", Buffer.from("Hello")]]));
    const archive = bytes.toString("base64");
    const generation = {
      modelAccess: "credential",
      modelCredentialId: model.id,
      reasoning: "high",
      sandbox: "modal",
      sandboxCredentialId: sandbox.id,
      harborEnvironment: "modal",
      harborCredentialId: sandbox.id,
    };
    const body = {
      description: "Try the SDK",
      paths: "README.md",
      fileCount: 1,
      archive,
      generation,
    };
    expect((await post(`${REPO}/tasks/from-docs`, body)).status).toBe(409);
    const connected = await post("/api/orgs/mupt-ai/repos", {
      fullName: "Mupt-AI/self-bench",
      list: "docs-checks",
    });
    const { repo } = await connected.json();
    const target = `/api/orgs/mupt-ai/repos/${repo.docsDataset}`;
    const { task } = await (await post(`${REPO}/tasks/from-docs`, body)).json();
    expect(task).toMatchObject({ title: body.description });
    expect((started[0]?.input.candidate as ScenarioCandidate | undefined)?.request).toContain(
      "independent consumer project",
    );
    expect(started[0]?.input.run.generation?.settings.authorModel).toBeTruthy();
    const endpoint = `${target}/docs-comparison`;
    const plan = () =>
      site.request(`${endpoint}?sandbox=modal&sandboxCredentialId=${sandbox.id}`, { headers });
    expect((await plan()).status).toBe(409);
    const prefix = `runs/${task.runId}/authoring/${task.candidateId}/round-1`;
    const sourceBundle = await artifacts.put(
      `${prefix}/source-task.tar.gz`,
      await gzippedTar({ ...submission, "workspace/package.json": "{}\n" }),
      "application/gzip",
    );
    await artifacts.put(
      `${prefix}/result.json`,
      Buffer.from(JSON.stringify({ kind: "submitted", task: { ...task, sourceBundle } })),
      "application/json",
    );
    const store = createTaskStore(site.db);
    await store.settle(task.runId, task.candidateId, {
      stage: "accepted",
      pipelineStatus: "accepted",
      bundleKey: `runs/${task.runId}/harbor-task.tar.gz`,
    });
    expect(
      (
        await site.request(`${target}/tasks/${task.runId}/${task.taskId}/review`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ decision: "approve" }),
        })
      ).status,
    ).toBe(200);
    const { tasks } = await (await plan()).json();
    expect(tasks).toEqual([{ runId: task.runId, taskId: task.taskId }]);
    const prepare = () =>
      post(endpoint, {
        action: "prepare",
        tasks,
        snapshot: { archive, name: "With Docs", archiveSha256: sha256(bytes), fileCount: 1 },
        generation: { verificationOnly: true, sandbox: "modal", sandboxCredentialId: sandbox.id },
      });
    const result = await (await prepare()).json();
    expect(result).toEqual({ id: expect.any(Number), ready: false });
    expect(await (await prepare()).json()).toEqual({ ...result, canRetry: true });
    expect(await (await post(endpoint, { action: "status", tasks, id: result.id })).json()).toEqual(
      result,
    );
    expect(started).toHaveLength(2);
    const fail = async () => {
      const detail = await (
        await site.request(`${target}/environments/${result.id}`, { headers })
      ).json();
      const draft = started.at(-1)?.input.revision?.draft;
      if (!draft) throw new Error("Missing docs variant");
      await store.variants.settle(detail.tasks[0].runId, draft.candidateId, {
        stage: "failed",
        pipelineStatus: "infrastructure_failed",
      });
    };
    const poll = { action: "status", tasks, id: result.id };
    const retryGeneration = {
      verificationOnly: true,
      sandbox: "modal",
      sandboxCredentialId: sandbox.id,
    };
    expect(await (await post(endpoint, { ...poll, retryGeneration })).json()).toEqual({
      ...result,
      canRetry: true,
    });
    await fail();
    expect(await (await post(endpoint, { ...poll, retryGeneration })).json()).toEqual(result);
    await fail();
    expect((await post(endpoint, poll)).status).toBe(409);
    expect(started).toHaveLength(3);
  } finally {
    await site.stop();
  }
});
