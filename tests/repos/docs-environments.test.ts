import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOCS_CONTEXT_ARCHIVE, docsScript } from "../../src/contracts/docs-checks.js";
import { createTaskStore } from "../../src/db/tasks.js";
import { stageBaseContext } from "../../src/generation/images/contexts.js";
import { compileSubmission } from "../../src/generation/task/submission-compiler.js";
import { extractRegularArchive } from "../../src/lib/archive.js";
import { packDocs } from "../../src/lib/docs-archive.js";
import { sha256 } from "../../src/lib/hash.js";
import { withTemporaryDirectory } from "../../src/sandbox/temporary.js";
import { memoryVault } from "../support/evaluation-vault.js";
import { prFixture, REPO } from "../support/pr-fixture.js";
import { submission } from "../support/submission-fixture.js";
import { gzippedTar, tarEntries } from "../support/tar.js";

const workspace = "/api/orgs/mupt-ai";
const dataset = `${workspace}/repos/evals/docs-fixture`;
const other = `${workspace}/repos/evals/other-fixture`;

function upload(name: string, bytes: Buffer) {
  return { name, archive: bytes.toString("base64"), archiveSha256: sha256(bytes) };
}

test("large before/after docs reach private build contexts, and rebuilds use the frozen bytes", async () => {
  const vault = memoryVault();
  const model = await vault.credentials.create(
    2,
    { name: "Synthetic Model", kind: "openai", auth: "api-key", value: "fixture-key" },
    {},
  );
  const sandbox = await vault.credentials.create(
    2,
    {
      name: "Synthetic Sandbox",
      kind: "modal",
      auth: "api-key",
      value: "fixture-key",
      tokenId: "fixture-id",
    },
    {},
  );
  const generation = { verificationOnly: true, sandbox: "modal", sandboxCredentialId: sandbox.id };
  const { site, headers, artifacts, started } = await prFixture({ vault });
  try {
    const post = (path: string, body: unknown, auth = headers) =>
      site.request(path, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const get = (path: string) => site.request(path, { headers });
    for (const name of ["Docs Fixture", "Other Fixture"])
      expect((await post(`${workspace}/evals`, { name })).status).toBe(201);
    const response = await post(`${dataset}/tasks/from-scenario`, {
      title: "Consume the SDK",
      scenario: "Use a synthetic SDK to print a greeting.",
      difficulty: "easy",
      generation: {
        authorModel: "gpt-6-astra",
        verifierModel: "gpt-6-sol",
        reasoning: "medium",
        modelAccess: "credential",
        modelCredentialId: model.id,
        sandbox: "modal",
        sandboxCredentialId: sandbox.id,
        harborEnvironment: "modal",
        harborCredentialId: sandbox.id,
      },
    });
    expect(response.status).toBe(201);
    const { task } = await response.json();
    const original = { ...submission, "workspace/package.json": "{}\n" };
    const prefix = `runs/${task.runId}/authoring/${task.candidateId}/round-1`;
    const sourceBundle = await artifacts.put(
      `${prefix}/source-task.tar.gz`,
      await gzippedTar(original),
      "application/gzip",
    );
    await artifacts.put(
      `${prefix}/result.json`,
      Buffer.from(
        JSON.stringify({
          kind: "submitted",
          task: {
            runId: task.runId,
            taskId: task.taskId,
            candidateId: task.candidateId,
            sourceBundle,
          },
        }),
      ),
      "application/json",
    );
    const store = createTaskStore(site.db);
    const parent = await store.settle(task.runId, task.candidateId, {
      stage: "accepted",
      pipelineStatus: "accepted",
      bundleKey: `runs/${task.runId}/harbor-task.tar.gz`,
    });
    expect(parent).toBeTruthy();
    await vault.credentials.remove(2, model.id);
    const create = (name: string, bytes: Buffer) =>
      post(`${dataset}/environments/docs`, { ...upload(name, bytes), generation });
    expect((await create("Not yet approved", await packDocs(new Map()))).status).toBe(409);
    expect(
      (
        await site.request(`${dataset}/tasks/${task.runId}/${task.taskId}/review`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ decision: "approve" }),
        })
      ).status,
    ).toBe(200);

    const common = randomBytes(780_000).toString("base64");
    const before = await packDocs(
      new Map([
        ["docs/common.md", Buffer.from(common)],
        ["docs/old.md", Buffer.from("old")],
      ]),
    );
    const after = await packDocs(
      new Map([
        ["docs/common.md", Buffer.from(common)],
        ["docs/new.md", Buffer.from("new")],
      ]),
    );
    expect(before.toString("base64").length).toBeGreaterThan(1024 * 1024);
    expect(
      (
        await post(`${dataset}/environments`, {
          environment: {
            name: "Old",
            script: docsScript(before.toString("base64").slice(0, 70_000)),
          },
        })
      ).status,
    ).toBe(400);
    expect((await post(`${REPO}/environments/docs`, upload("Wrong dataset", before))).status).toBe(
      409,
    );
    expect(
      (
        await post(`${dataset}/environments/docs`, upload("Wrong origin", before), {
          ...headers,
          origin: "https://invalid.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post(`${dataset}/environments/docs`, {
          ...upload("Changed digest", before),
          archiveSha256: sha256(after),
          generation,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(`${dataset}/environments/docs`, {
          name: "No arbitrary refs",
          archive: sourceBundle,
        })
      ).status,
    ).toBe(400);
    expect((await create("Invalid gzip", Buffer.from("not gzip"))).status).toBe(400);
    expect(started).toHaveLength(1);
    expect(await (await get(`${dataset}/environments`)).json()).toEqual({ environments: [] });

    let beforeId = 0;
    await withTemporaryDirectory("selfbench-docs-test-", async (root) => {
      const hashes: string[] = [];
      for (const [label, bytes] of [
        ["Before", before],
        ["After", after],
      ] as const) {
        const created = await create(label, bytes);
        expect(created.status).toBe(201);
        const { environment, failures } = await created.json();
        expect(failures).toBeUndefined();
        expect(environment).toMatchObject({ name: label, docsArchiveSha256: sha256(bytes) });
        expect(environment).not.toHaveProperty("script");
        expect(Object.keys(environment).sort()).toEqual([
          "createdAt",
          "createdBy",
          "docsArchiveSha256",
          "id",
          "name",
          "tasks",
        ]);
        if (label === "Before") beforeId = environment.id;

        const run = started.at(-1)?.input;
        const draft = run?.revision?.draft;
        if (!run || !draft) throw new Error("No staged draft");
        expect(run.revision?.verifyOnly).toBe(true);
        expect(run.run.generation?.verificationOnly).toBe(true);
        expect(run.run.generation?.settings.modelCredentialId).toBeUndefined();
        const directory = join(root, label);
        await mkdir(directory);
        const stagedPath = join(root, `${label}-draft.tar.gz`);
        await writeFile(stagedPath, await artifacts.get(draft.sourceBundle));
        await extractRegularArchive(stagedPath, directory);
        expect(await readFile(join(directory, "instruction.md"), "utf8")).toBe(
          original["instruction.md"],
        );
        expect(await readFile(join(directory, "test.patch"), "utf8")).toBe(original["test.patch"]);
        expect(await readFile(join(directory, "gold.patch"), "utf8")).toBe(original["gold.patch"]);
        expect(await readFile(join(directory, "Dockerfile"), "utf8")).toBe(
          `${original.Dockerfile.trimEnd()}\n\nADD ${DOCS_CONTEXT_ARCHIVE} /app/\n`,
        );
        const outputs = {
          bundle: join(root, `${label}.tar.gz`),
          gate: join(root, `${label}-gate.tar.gz`),
        };
        const compiled = await compileSubmission(
          {
            repositoryUrl: "https://github.com/synthetic/sdk.git",
            directory,
            taskId: "consume-sdk",
            outputs,
            candidate: { kind: "scenario", title: "Test SDK", difficulty: "easy" },
          },
          {
            cloneRepository: async () => {
              throw new Error("No repository clone expected");
            },
            registry: {
              fetch: Object.assign(
                async () =>
                  new Response(null, {
                    headers: { "docker-content-digest": `sha256:${"a".repeat(64)}` },
                  }),
                { preconnect: () => {} },
              ),
            },
          },
        );
        expect(compiled.compileErrors).toEqual([]);
        hashes.push(compiled.fingerprints?.base ?? "");
        const compiledDir = join(root, `${label}-gate`);
        await mkdir(compiledDir);
        await extractRegularArchive(outputs.gate, compiledDir);
        const taskDir = join(compiledDir, "harbor-task");
        const context = join(root, `${label}-context`);
        await stageBaseContext(taskDir, context, undefined);
        for (const dir of [context, join(taskDir, "environment"), join(taskDir, "tests")])
          expect(await readFile(join(dir, DOCS_CONTEXT_ARCHIVE))).toEqual(bytes);
        expect(
          (await tarEntries(await readFile(join(context, DOCS_CONTEXT_ARCHIVE)))).map(
            (e) => e.path,
          ),
        ).toEqual(["docs/common.md", label === "Before" ? "docs/old.md" : "docs/new.md"]);
        expect(
          (await readFile(join(context, "Dockerfile"), "utf8")).includes(
            `ADD ${DOCS_CONTEXT_ARCHIVE} /app/`,
          ),
        ).toBe(true);
        if (label === "Before") {
          const tasks = (await (await get(`${dataset}/environments/${beforeId}`)).json()).tasks;
          await store.variants.settle(tasks[0].runId, draft.candidateId, {
            stage: "failed",
            pipelineStatus: "infrastructure_failed",
          });
        }
      }
      expect(hashes[0]).not.toBe(hashes[1]);
    });
    expect((await post(`${other}/environments/${beforeId}/build`, {})).status).toBe(404);
    expect((await post(`${dataset}/environments/${beforeId}/build`, { generation })).status).toBe(
      202,
    );
    const rebuilt = started.at(-1)?.input.revision?.draft;
    if (!rebuilt) throw new Error("No rebuilt draft");
    await withTemporaryDirectory("selfbench-docs-rebuild-", async (root) => {
      const path = join(root, "draft.tar.gz");
      const unpacked = join(root, "draft");
      await mkdir(unpacked);
      await writeFile(path, await artifacts.get(rebuilt.sourceBundle));
      await extractRegularArchive(path, unpacked);
      expect(await readFile(join(unpacked, DOCS_CONTEXT_ARCHIVE))).toEqual(before);
    });
    expect((await create("Empty", await packDocs(new Map()))).status).toBe(201);
    const emptyDraft = started.at(-1)?.input.revision?.draft;
    expect(emptyDraft?.sourceBundle.sha256).toBe(sourceBundle.sha256);
    // The pinned workflow client uses the older script envelope with the same opaque field.
    expect(
      (
        await post(`${dataset}/environments`, {
          environment: { name: "Pinned Client", script: "true" },
          generation,
        })
      ).status,
    ).toBe(201);
    expect(started.at(-1)?.input.revision?.verifyOnly).toBe(true);
    expect(started.at(-1)?.input.run.generation?.verificationOnly).toBe(true);
  } finally {
    await site.stop();
  }
}, 20_000);
