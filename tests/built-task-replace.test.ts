import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupStore } from "../src/db/groups.js";
import type { ConnectedRepo } from "../src/db/repos.js";
import { repositoryTasks } from "../src/evaluation/frozen-tasks.js";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { unpackTrialTask } from "../src/evaluation/task-bundle.js";
import { taskToml } from "../src/generation/task/render.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { harborTaskToml } from "./support/harbor-registry.js";
import { gzippedTar, taskBundle } from "./support/tar.js";
import { seedTasks } from "./support/task-rows.js";
import { testKey } from "./support/test-key.js";

const image = (name: string) => `registry.test/tasks/${name}@sha256:${"a".repeat(64)}`;
const images = { agent: image("agent"), verifier: image("verifier") };
const OLD = "runs/run-old/verify/candidate/harbor-task.tar.gz";

/** A compiled task as its author would edit and pack it again. */
const compiled = (files: Record<string, string> = {}, greenfield = false) =>
  gzippedTar({
    "task.toml": taskToml({
      taskId: "fix-rows",
      difficulty: "medium",
      repo: "r",
      scenario: {
        title: "Rows",
        workspaceCommit: "c".repeat(40),
        ...(greenfield ? { greenfield: true as const } : {}),
      },
    }),
    "instruction.md": "Keep every row.\n",
    "environment/Dockerfile": "FROM ubuntu:24.04\n",
    "tests/Dockerfile": "FROM ubuntu:24.04\n",
    "tests/test.sh|755": "#!/bin/bash\nexit 0\n",
    ...files,
  });

let f: Awaited<ReturnType<typeof evaluationServer>>;
let custom: ConnectedRepo;
let vault: ReturnType<typeof memoryVault>;
/** The workspace's one group, whose member is the fixture's repository (GitHub id 1). */
const groups = { list: async () => [{ id: 5, repositoryIds: [1] }] } as unknown as GroupStore;
beforeEach(async () => {
  vault = memoryVault();
  f = await evaluationServer(vault, { groups });
  const created = await f.repos.createEval({
    orgId: f.repo.orgId,
    slug: "imports",
    createdBy: f.user.id,
  });
  if (!created) throw new Error("No custom benchmark");
  custom = created;
});
afterEach(() => f.close());

/** An approved task of `repo`, running on images as an accepted one does. */
async function approvedTask(repo: ConnectedRepo) {
  await f.artifacts.put(OLD, await taskBundle("fix-rows"), "application/gzip");
  await f.artifacts.put(
    "runs/run-old/provenance/candidate.json",
    Buffer.from('{"messages":[{"content":"Rows are lost"}]}'),
    "application/json",
  );
  await seedTasks(f.db, [
    {
      repoId: repo.id,
      runId: "run-old",
      candidateId: "candidate",
      taskId: "fix-rows",
      sourcePr: 7,
      pipelineStatus: "accepted",
      bundleKey: OLD,
      images,
    },
  ]);
  const task = await f.tasks.find(repo.id, "run-old", "fix-rows");
  if (!task) throw new Error("No task");
  return f.tasks.review(task.id, { decision: "approve", note: "", userId: f.user.id });
}

const url = (repo: ConnectedRepo, task = "run-old/fix-rows") =>
  `/api/orgs/avyay/repos/${repo.fullName}/tasks/${task}`;
const put = (path: string, body: Buffer, headers: Record<string, string> = {}, user = 1) =>
  f.request(
    path,
    {
      method: "PUT",
      headers: { "content-type": "application/gzip", ...headers },
      body: new Uint8Array(body),
    },
    user,
  );

for (const origin of ["custom benchmark", "repository benchmark"])
  test(`a ${origin}'s task is replaced, and evaluations run the new version`, async () => {
    const repo = origin === "custom benchmark" ? custom : f.repo;
    const old = await approvedTask(repo);
    const { secret } = await f.apiKeys.create(f.user.id, { name: "w", scope: "write" });
    const file = await compiled();
    const id = crypto.randomUUID();
    const send = (start: number, end: number) =>
      fetch(`${f.origin}${url(repo)}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/gzip",
          "x-upload-id": id,
          "content-range": `bytes ${start}-${end - 1}/${file.length}`,
        },
        body: new Uint8Array(file.subarray(start, end)),
      });
    expect((await send(0, 10)).status).toBe(202);
    const done = await send(10, file.length);
    expect(done.status).toBe(200);
    const { task, digest } = await done.json();
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(task).toMatchObject({ taskId: "fix-rows", state: "accepted", sourcePr: 7 });
    expect(task.runId).not.toBe("run-old");

    // The benchmark now holds the new version in the old one's place, approved by the uploader.
    const listed = (await f.tasks.listForRepo(repo.id)).filter((t) => t.taskId === "fix-rows");
    expect(listed.map((t) => [t.runId, t.review?.decidedBy])).toEqual([[task.runId, "avyay"]]);
    const [selected] = await repositoryTasks(f.tasks, repo.id, [task]);
    if (!selected) throw new Error("Replacement is not runnable");
    // The old images hold the old files, so the new version builds its own Dockerfiles.
    expect(selected.images).toBeUndefined();
    const root = await mkdtemp(join(tmpdir(), "replaced-"));
    try {
      const directory = await unpackTrialTask(
        f.artifacts,
        { sandbox: "docker" },
        selected,
        root,
        {},
      );
      expect(await readFile(join(directory, "instruction.md"), "utf8")).toBe("Keep every row.\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    // A later revision still reads what the task was written from.
    expect(
      await f.artifacts.stat(`runs/${task.runId}/provenance/${task.candidateId}.json`),
    ).toBeDefined();

    // The old version leaves the benchmark, but earlier runs' bundle stays.
    await expect(repositoryTasks(f.tasks, repo.id, [old])).rejects.toThrow("No selected tasks");
    expect(await f.artifacts.stat(OLD)).toBeDefined();
    for (const prefix of ["harbor-uploads", "harbor-staging"])
      expect(await f.artifacts.list(prefix)).toEqual([]);
    expect((await put(url(repo), file)).status).toBe(404);
  });

test("an upload that can't stand in for the task is refused and changes nothing", async () => {
  const old = await approvedTask(f.repo);
  const refused = async (body: Buffer, error: string) => {
    const response = await put(url(f.repo), body);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain(error);
  };
  await refused(
    await compiled({ "task.toml": harborTaskToml("selfbench/other") }),
    "Task name mismatch: selfbench/fix-rows",
  );
  // Trials of a built task refuse settings a registry task may have.
  await refused(
    await compiled({ "task.toml": harborTaskToml("selfbench/fix-rows") }),
    "task.toml sets",
  );
  await refused(await compiled({}, true), "Only a custom benchmark's tasks can be greenfield");
  // execution-task.tar.gz names the old images, which would run the old files.
  await refused(
    await compiled({ "tests/Dockerfile": `FROM ${images.verifier}\n` }),
    "not execution-task.tar.gz",
  );
  expect(await f.tasks.find(f.repo.id, "run-old", "fix-rows")).toEqual(old);
  for (const prefix of ["harbor-uploads", "harbor-staging", "harbor-private"])
    expect(await f.artifacts.list(prefix)).toEqual([]);
});

test("replacing needs the workspace, write access, and an approved task", async () => {
  const old = await approvedTask(custom);
  const file = await compiled();
  const read = await f.apiKeys.create(f.user.id, { name: "r", scope: "read" });
  expect((await put(url(custom), file, { authorization: `Bearer ${read.secret}` })).status).toBe(
    403,
  );
  expect((await put(url(custom), file, { origin: "https://elsewhere.test" })).status).toBe(403);
  expect((await put(url(custom), file, {}, 2)).status).toBe(404);
  // The task is another benchmark's of the same workspace.
  expect((await put(url(f.repo), file)).status).toBe(404);
  await f.tasks.clearReview(old.id);
  expect((await put(url(custom), file)).status).toBe(409);
  expect((await f.tasks.find(custom.id, "run-old", "fix-rows"))?.bundleKey).toBe(OLD);
});

test("replacing waits for unfinished runs and environment checks", async () => {
  const old = await approvedTask(f.repo);
  const file = await compiled();
  const refusal = async () => {
    const response = await put(url(f.repo), file);
    expect(response.status).toBe(409);
    return (await response.json()).error;
  };
  const environment = await f.tasks.variants.createEnvironment({
    repoId: f.repo.id,
    name: "Docs",
    script: "true",
    createdBy: f.user.id,
  });
  await f.tasks.variants.reserve({
    environmentId: environment.id,
    parentId: old.id,
    repoId: f.repo.id,
    runId: "run-variant",
    candidateId: "candidate",
    taskId: "fix-rows",
    startedBy: f.user.id,
  });
  expect(await refusal()).toContain("environment checks");
  // A check that started while the upload was being frozen still holds the swap off.
  const version = { runId: "upload-late", bundleKey: "late", userId: f.user.id };
  expect(await f.tasks.replace(old.id, version)).toBe(false);
  expect(await f.tasks.find(f.repo.id, "run-old", "fix-rows")).toEqual(old);
  const credential = async (kind: string) =>
    (
      await (
        await f.request("/api/orgs/avyay/credentials", {
          method: "POST",
          body: JSON.stringify({ name: kind, kind, value: testKey(kind) }),
        })
      ).json()
    ).id;
  const run = await f.request(`${f.base}/batches`, {
    method: "POST",
    body: JSON.stringify({
      id: crypto.randomUUID(),
      models: [
        { catalogId: "gpt-6-sol", credentialId: await credential("openai"), harnesses: ["codex"] },
      ],
      sandbox: "e2b",
      sandboxCredentialId: await credential("e2b"),
    }),
  });
  expect(run.status).toBe(202);
  expect(await refusal()).toContain("unfinished runs");
});

test("a group's unfinished run of the repository's tasks also holds off a replacement", async () => {
  await approvedTask(f.repo);
  const { repoId: _, ...run } = evaluationInput();
  const input = { ...run, groupId: 5 };
  await vault.batches.insert({
    id: crypto.randomUUID(),
    orgId: f.repo.orgId,
    scope: { groupId: 5 },
    createdAt: input.createdAt,
    signature: "test",
    inputs: [input],
  });
  const response = await put(url(f.repo), await compiled());
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain("unfinished runs");
});

test("replacing a scored built task warns first, then drops its old results", async () => {
  await approvedTask(f.repo);
  const input = {
    ...evaluationInput(),
    repoId: f.repo.id,
    tasks: [{ runId: "run-old", taskId: "fix-rows", bundleKey: OLD }],
  };
  const run = initialEvaluation(input, input.modelName);
  run.status = "completed";
  for (const trial of run.trials) Object.assign(trial, { status: "failed", error: "boom" });
  await saveEvaluation(f.artifacts, run);
  // An errored trial is no score, so it needs no confirmation; a scored one does.
  const errored = await put(url(f.repo), await compiled());
  expect(errored.status).toBe(200);
  const { task } = await errored.json();

  const next = { ...input, id: crypto.randomUUID(), tasks: [{ ...task, bundleKey: OLD }] };
  const scored = initialEvaluation(next, next.modelName);
  scored.status = "completed";
  for (const trial of scored.trials)
    Object.assign(trial, { status: "completed", rewards: { reward: 0 } });
  await saveEvaluation(f.artifacts, scored);
  const path = url(f.repo, `${task.runId}/fix-rows`);
  const warned = await put(path, await compiled());
  expect(warned.status).toBe(409);
  expect((await warned.json()).error).toContain("1 scored result.");
  expect((await put(`${path}?dropResults=true`, await compiled())).status).toBe(200);
  const shown = (
    await (await f.request(`/api/orgs/avyay/repos/${f.repo.fullName}/evaluations`)).json()
  ).runs;
  expect(shown.flatMap((r: { trials: unknown[] }) => r.trials)).toEqual([]);
});
