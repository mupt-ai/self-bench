import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { createBenchmarkStore } from "../src/db/benchmarks.js";
import { createReleaseStore } from "../src/db/releases.js";
import { releases } from "../src/db/schema.js";
import { benchmarkDataset } from "../src/evaluation/dataset.js";
import {
  evaluationPrefix,
  getEvaluation,
  initialEvaluation,
  saveEvaluation,
} from "../src/evaluation/store.js";
import { purgeHiddenResults } from "../src/evaluation/trials/purge.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { publishedTask } from "./support/harbor-registry.js";

async function gzipTar(files: Record<string, string>) {
  const archive = pack();
  for (const [name, body] of Object.entries(files)) archive.entry({ name }, body);
  archive.finalize();
  const chunks = [];
  for await (const chunk of archive) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}

const dataset = () => {
  const files: Record<string, string> = {
    "dataset.toml": `[dataset]\nname="local/sample"\n${["one", "two"].map((t) => `[[tasks]]\nname="local/${t}"`).join("\n")}`,
  };
  for (const slug of ["one", "two"])
    for (const [path, body] of Object.entries(publishedTask(`local/${slug}`).files))
      files[`${slug}/${path}`] = body;
  return gzipTar(files);
};

test("purging deletes a replaced task's files, keeps its rows, and spares runs a release uses", async () => {
  const f = await evaluationServer(memoryVault());
  const base = `${f.benchmarks}/local/sample`;
  const store = createBenchmarkStore(f.db);
  try {
    const imported = await f.request(`${f.benchmarks}/import`, {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(await dataset()),
    });
    const id = (await imported.json()).benchmark.id;
    const before = await store.tasks(id);
    const scope = { benchmarkId: id };
    const { repoId: _, ...input } = { ...evaluationInput(), tasks: before };
    const run = initialEvaluation({ ...input, benchmarkId: id }, input.modelName);
    run.status = "completed";
    const keyOf = (index: number, kind: string) =>
      `${evaluationPrefix(scope, run.id)}${kind}/${index}`;
    for (const [index, trial] of run.trials.entries()) {
      Object.assign(trial, {
        status: "completed",
        rewards: { reward: 1 },
        log: "log",
        artifacts: [`${index}/result.json`],
        solverArchiveKey: `${keyOf(index, "solver")}.tar.gz`,
      });
      await f.artifacts.put(
        `${keyOf(index, "artifacts")}/result.json`,
        Buffer.from("{}"),
        "application/json",
      );
      await f.artifacts.put(
        `${keyOf(index, "solver")}.tar.gz`,
        Buffer.from("x"),
        "application/gzip",
      );
    }
    await saveEvaluation(f.artifacts, run);
    const exists = async (index: number) => ({
      artifact: !!(await f.artifacts.stat(`${keyOf(index, "artifacts")}/result.json`)),
      archive: !!(await f.artifacts.stat(`${keyOf(index, "solver")}.tar.gz`)),
    });

    // Nothing is hidden before a task is replaced.
    const live = () => benchmarkDataset(() => store.tasks(id), { replaceable: true });
    expect(
      await purgeHiddenResults(f.artifacts, scope, f.repo.orgId, live(), undefined, true),
    ).toEqual({
      applied: true,
      runs: 0,
      trials: 0,
      keptForReleases: 0,
    });

    const replaced = await f.request(`${base}/tasks/local/two?dropResults=true`, {
      method: "PUT",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(
        await gzipTar(publishedTask("local/two", { "instruction.md": "New.\n" }).files),
      ),
    });
    expect(replaced.status).toBe(200);
    const taskTwo = run.trials.findIndex((trial) => trial.taskId === "local/two");

    // A release naming the run keeps it.
    const used = { usesEvaluations: async () => new Set([run.id]) };
    expect(
      await purgeHiddenResults(f.artifacts, scope, f.repo.orgId, live(), used, true),
    ).toMatchObject({
      trials: 0,
      keptForReleases: 1,
    });
    expect((await exists(taskTwo)).artifact).toBeTrue();

    // A dry run reports and deletes nothing.
    expect(
      await purgeHiddenResults(f.artifacts, scope, f.repo.orgId, live(), undefined, false),
    ).toEqual({
      applied: false,
      runs: 1,
      trials: 1,
      keptForReleases: 0,
    });
    expect(await exists(taskTwo)).toEqual({ artifact: true, archive: true });

    // The route purges it, once.
    const purge = (query: string) =>
      f.request(`${base}/evaluations/purge${query}`, { method: "POST" });
    expect(await (await purge("")).json()).toMatchObject({ applied: false, trials: 1 });
    expect(await (await purge("?apply=true")).json()).toEqual({
      applied: true,
      runs: 1,
      trials: 1,
      keptForReleases: 0,
    });
    expect(await exists(taskTwo)).toEqual({ artifact: false, archive: false });
    const other = run.trials.findIndex((trial) => trial.taskId === "local/one");
    expect(await exists(other)).toEqual({ artifact: true, archive: true });
    // Files a grade in flight wrote back after the purge are swept by the next one.
    const straggler = `${keyOf(taskTwo, "artifacts")}/late.txt`;
    const notes = `${keyOf(taskTwo, "failures")}.md`;
    await f.artifacts.put(straggler, Buffer.from("late"), "text/plain");
    await f.artifacts.put(notes, Buffer.from("late"), "text/markdown");
    expect(await (await purge("?apply=true")).json()).toMatchObject({ runs: 0, trials: 0 });
    expect(await f.artifacts.stat(straggler)).toBeUndefined();
    expect(await f.artifacts.stat(notes)).toBeUndefined();
    expect((await exists(other)).artifact).toBeTrue();

    // The row stays in place, so positions don't move, and just holds no files.
    const kept = await getEvaluation(f.artifacts, scope, run.id);
    expect(kept?.trials).toHaveLength(run.trials.length);
    expect(kept?.trials[taskTwo]).toMatchObject({ taskId: "local/two", log: "", artifacts: [] });
    expect(kept?.trials[taskTwo]?.solverArchiveKey).toBeUndefined();
    expect(kept?.trials[other]?.log).toBe("log");
  } finally {
    await f.close();
  }
});

test("a release's private detail marks the evaluations whose files it needs", async () => {
  const f = await evaluationServer(memoryVault());
  try {
    const named = crypto.randomUUID();
    const other = crypto.randomUUID();
    await f.db.insert(releases).values({
      id: crypto.randomUUID(),
      orgId: f.repo.orgId,
      githubRepoId: 1,
      fullName: "avyay/repo",
      publisherLogin: "avyay",
      releasedBy: f.user.id,
      releasedByLogin: "avyay",
      hash: "h",
      payload: {},
      detail: { results: { setting: { task: { evaluationId: named, trialIndex: 0 } } } },
    });
    const store = createReleaseStore(f.db);
    expect(await store.usesEvaluations(f.repo.orgId, [named, other])).toEqual(new Set([named]));
    expect(await store.usesEvaluations(f.repo.orgId + 1, [named])).toEqual(new Set());
  } finally {
    await f.close();
  }
});
