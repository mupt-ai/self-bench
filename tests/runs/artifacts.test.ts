import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandBundle } from "../../src/artifacts/bundle.js";
import { LocalArtifactStore } from "../../src/artifacts/index.js";
import { readProject } from "../../src/artifacts/project.js";
import { shareSnapshot } from "../../src/artifacts/snapshot-store.js";
import { listArchivedRuns } from "../../src/generation/runs/archived.js";
import { candidateArtifacts } from "../../src/generation/runs/artifacts.js";
import { runCommand } from "../../src/lib/process.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-viewer-"));
  roots.push(root);
  return root;
}

async function writeHarborTask(directory: string, name: string): Promise<void> {
  await mkdir(join(directory, "environment"), { recursive: true });
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(
    join(directory, "task.toml"),
    `[task]\nname = "${name}"\n\n[metadata]\ndifficulty = "medium"\n`,
  );
  await writeFile(join(directory, "instruction.md"), "Do the thing.\n");
  await writeFile(join(directory, "environment/Dockerfile"), "FROM scratch\n");
  await writeFile(join(directory, "environment/repo.tar.gz"), Buffer.from([0x1f, 0x8b, 0, 0]));
  await writeFile(join(directory, "tests/test.patch"), "diff --git a/x b/x\n");
}

describe("artifact store listing", () => {
  test("lists keys under a prefix and groups candidate artifacts", async () => {
    const root = await temporaryRoot();
    const store = new LocalArtifactStore(root);
    await store.put(
      "runs/run-1/audits/task-a/abc.json",
      Buffer.from('{"accepted":true}'),
      "application/json",
    );
    await store.put("runs/run-1/provenance/cand-a.json", Buffer.from("{}"), "application/json");
    const record = {
      stage: "authoring" as const,
      round: 1,
      turn: 2,
      attempt: 1,
      prefix: "runs/run-1/authoring/cand-a/round-1/turn-2/attempt-1",
      startedAt: "2026-09-23T10:00:00Z",
    };
    await store.put(
      `${record.prefix}/agent.json`,
      Buffer.from(JSON.stringify(record)),
      "application/json",
    );
    const finished = {
      ...record,
      turn: 1,
      prefix: "runs/run-1/authoring/cand-a/round-1/turn-1/attempt-1",
      startedAt: "2026-09-23T09:00:00Z",
    };
    await store.put(
      `${finished.prefix}/agent.json`,
      Buffer.from(JSON.stringify(finished)),
      "application/json",
    );
    await store.put(
      `${finished.prefix}/result.json`,
      Buffer.from(JSON.stringify({ finishedAt: "2026-09-23T09:30:00Z", exitCode: 0 })),
      "application/json",
    );

    const listed = await store.list("runs/run-1/audits/task-a");
    expect(listed.map((entry) => entry.key)).toEqual(["runs/run-1/audits/task-a/abc.json"]);
    expect(await store.list("runs/run-1/missing")).toEqual([]);

    const artifacts = await candidateArtifacts(store, "run-1", {
      taskId: "task-a",
      candidateId: "cand-a",
    });
    expect(artifacts.groups.audits).toHaveLength(1);
    expect(artifacts.agents).toEqual([
      { ...finished, finishedAt: "2026-09-23T09:30:00Z", exitCode: 0 },
      record,
    ]);
    expect(artifacts.groups.provenance.map((entry) => entry.key)).toEqual([
      "runs/run-1/provenance/cand-a.json",
    ]);

    await store.put(
      "runs/run-2/authoring/cand-d/attempt-1/modal.log",
      Buffer.from("log"),
      "text/plain",
    );
    // Newest run first: run-2 was written after every run-1 object.
    expect((await listArchivedRuns(store)).map((run) => run.runId)).toEqual(["run-2", "run-1"]);
  });

  test("the viewer opens the bundle the task runs, such as its converted one", async () => {
    const store = new LocalArtifactStore(await temporaryRoot());
    const put = (key: string) => store.put(key, Buffer.from("tar"), "application/gzip");
    const legacy = "runs/run-1/verify/cand/authoring-round-1/compile/attempt-1";
    const converted = "runs/run-1/conversion/cand/2026-10-29T00-00-00-000Z";
    await put(`${legacy}/harbor-task.tar.gz`);
    await put(`${legacy}/execution-1/execution-task.tar.gz`);
    // A later attempt that failed its gates left a compiled bundle the task does not run.
    await put(`${converted}/harbor-task.tar.gz`);
    await put(`${converted}/execution-2/execution-task.tar.gz`);
    const listed = await candidateArtifacts(store, "run-1", {
      taskId: "task",
      candidateId: "cand",
      bundleKey: `${converted}/execution-2/execution-task.tar.gz`,
    });
    expect(listed.bundles[0]).toMatchObject({
      key: `${converted}/execution-2/execution-task.tar.gz`,
      stage: "conversion",
    });
    const unconverted = await candidateArtifacts(store, "run-1", {
      taskId: "task",
      candidateId: "cand",
      bundleKey: `${legacy}/execution-1/execution-task.tar.gz`,
    });
    expect(unconverted.bundles[0]?.key).toBe(`${legacy}/execution-1/execution-task.tar.gz`);
  });

  test("a failed archived-run scan lists nothing and is retried on the next request", async () => {
    const store = new LocalArtifactStore(await temporaryRoot());
    await store.put("runs/run-1/report.json", Buffer.from("{}"), "application/json");
    const list = store.list.bind(store);
    store.list = () => Promise.reject(new Error("store unavailable"));
    expect(await listArchivedRuns(store)).toEqual([]);
    store.list = list;
    expect((await listArchivedRuns(store)).map((run) => run.runId)).toEqual(["run-1"]);
  });
});

describe("harbor task directories and bundles", () => {
  async function storeBundle(root: string, key: string, wrapped: boolean) {
    const source = join(root, "source");
    await writeHarborTask(wrapped ? join(source, "harbor-task") : source, "selfbench/gamma");
    const archive = join(root, "bundle.tar.gz");
    await runCommand("tar", ["-czf", archive, "-C", source, "."]);
    const store = new LocalArtifactStore(join(root, "store"));
    await store.putFile(key, archive, "application/gzip");
    return store;
  }

  test("streams a stored bundle into viewer files", async () => {
    const root = await temporaryRoot();
    const key = "runs/run-2/environments/gamma/h/initial/trusted-compiler-v1/harbor-task.tar.gz";
    const store = await storeBundle(root, key, true);

    const bundle = await expandBundle(store, key);
    expect(bundle.taskId).toBe("gamma");
    expect(bundle.files.map((file) => file.path)).toEqual([
      "environment/Dockerfile",
      "environment/repo.tar.gz",
      "instruction.md",
      "task.toml",
      "tests/test.patch",
    ]);
    const byPath = new Map(bundle.files.map((file) => [file.path, file]));
    expect(byPath.get("instruction.md")?.text).toBe("Do the thing.\n");
    expect(byPath.get("environment/repo.tar.gz")).toEqual({
      path: "environment/repo.tar.gz",
      sizeBytes: 4,
    });
    await expect(expandBundle(store, "runs/run-2/missing.tar.gz")).rejects.toThrow("not found");
  });

  async function tarball(root: string, name: string, files: Record<string, string | Buffer>) {
    const source = join(root, name);
    for (const [path, contents] of Object.entries(files)) {
      await mkdir(join(source, path, ".."), { recursive: true });
      await writeFile(join(source, path), contents);
    }
    const archive = join(root, `${name}.tar.gz`);
    await runCommand("tar", ["-czf", archive, "-C", source, "."]);
    return readFile(archive);
  }

  test("reads a task's starting project, from its snapshot or inside an older bundle", async () => {
    const root = await temporaryRoot();
    const store = new LocalArtifactStore(join(root, "store"));
    const snapshot = await tarball(root, "snapshot", {
      "README.md": "# Demo\n",
      "src/app.ts": "export {};\n",
    });
    const expected = [
      { path: "README.md", sizeBytes: 7, text: "# Demo\n" },
      { path: "src/app.ts", sizeBytes: 11, text: "export {};\n" },
    ];
    // A run executes the converted bundle; the snapshot sits beside the compiled one above it.
    const compiled = "runs/run-6/verify/cand/r1/compile/attempt-1";
    await store.put(`${compiled}/repo.tar.gz`, snapshot, "application/gzip");
    await shareSnapshot(store, compiled);
    const execution = `${compiled}/execution-abc/execution-task.tar.gz`;
    expect((await readProject(store, execution, "cand"))?.files).toEqual(expected);
    // Older tasks with services have no snapshot of their own.
    const older = "runs/run-7/verify/cand/r1/compile/attempt-1/harbor-task.tar.gz";
    const bundle = await tarball(root, "bundle", {
      "harbor-task/environment/repo.tar.gz": snapshot,
    });
    await store.put(older, bundle, "application/gzip");
    expect((await readProject(store, older, "cand"))?.files).toEqual(expected);
    expect(await readProject(store, "runs/run-8/x/source-task.tar.gz", "cand")).toBeUndefined();
  });

  test("reads a compiled bundle from its gate task without streaming the snapshots", async () => {
    const root = await temporaryRoot();
    const directory = "runs/run-5/verify/cand-c/r1/compile/attempt-1";
    const key = `${directory}/harbor-task.tar.gz`;
    const store = await storeBundle(root, key, true);
    const full = join(root, "source");
    await writeFile(join(full, "harbor-task/tests/repo.tar.gz"), Buffer.from([0x1f, 0x8b, 0, 0]));
    const gate = join(root, "gate.tar.gz");
    await runCommand("tar", [
      "-czf",
      gate,
      "--exclude=harbor-task/environment/repo.tar.gz",
      "--exclude=harbor-task/tests/repo.tar.gz",
      "-C",
      full,
      "harbor-task",
    ]);
    await store.putFile(`${directory}/gate-task.tar.gz`, gate, "application/gzip");
    await store.put(`${directory}/repo.tar.gz`, Buffer.alloc(4096), "application/gzip");
    const opened: string[] = [];
    const openReadByKey = store.openReadByKey.bind(store);
    store.openReadByKey = (openedKey, ...rest) => {
      opened.push(openedKey);
      return openReadByKey(openedKey, ...rest);
    };

    const bundle = await expandBundle(store, key);
    expect(opened).toEqual([`${directory}/gate-task.tar.gz`]);
    expect(bundle.taskId).toBe("cand-c");
    expect(bundle.files.map((file) => [file.path, file.text === undefined])).toEqual([
      ["environment/Dockerfile", false],
      ["environment/repo.tar.gz", true],
      ["instruction.md", false],
      ["task.toml", false],
      ["tests/repo.tar.gz", true],
      ["tests/test.patch", false],
    ]);
    expect(bundle.files.find((file) => file.path === "tests/repo.tar.gz")?.sizeBytes).toBe(4096);
  });

  test("serves a re-read bundle from memory", async () => {
    const root = await temporaryRoot();
    const key = "runs/run-4/authoring/cand-b/source-task.tar.gz";
    const store = await storeBundle(root, key, false);
    const first = await expandBundle(store, key);
    let opened = 0;
    const openReadByKey = store.openReadByKey.bind(store);
    store.openReadByKey = (...args) => {
      opened += 1;
      return openReadByKey(...args);
    };

    expect(await expandBundle(store, key)).toBe(first);
    expect(opened).toBe(0);
  });

  test("reads a bundle whose task sits at the archive root", async () => {
    const root = await temporaryRoot();
    const key = "runs/run-3/authoring/cand-a/source-task.tar.gz";
    const bundle = await expandBundle(await storeBundle(root, key, false), key);
    expect(bundle.taskId).toBe("cand-a");
    expect(bundle.files.some((file) => file.path === "task.toml")).toBe(true);
  });
});
