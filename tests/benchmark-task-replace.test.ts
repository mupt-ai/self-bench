import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { createBenchmarkStore } from "../src/db/benchmarks.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { publishedTask } from "./support/harbor-registry.js";
import { testKey } from "./support/test-key.js";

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
    "dataset.toml": `[dataset]\nname="local/sample"\n${["one", "two", "three"].map((t) => `[[tasks]]\nname="local/${t}"`).join("\n")}`,
  };
  for (const slug of ["one", "two", "three"])
    for (const [path, body] of Object.entries(publishedTask(`local/${slug}`).files))
      files[`${slug}/${path}`] = body;
  return gzipTar(files);
};

const task = (name: string, instruction = "Write goodbye.txt.\n") =>
  gzipTar(publishedTask(name, { "instruction.md": instruction }).files);

test("one private task is replaced through an API key in chunks, leaving the others and old bundle", async () => {
  const f = await evaluationServer(memoryVault());
  const base = `${f.benchmarks}/local/sample`;
  const store = createBenchmarkStore(f.db);
  try {
    const imported = await f.request(`${f.benchmarks}/import`, {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(await dataset()),
    });
    expect(imported.status).toBe(201);
    const id = (await imported.json()).benchmark.id;
    const before = await store.tasks(id);
    const { secret } = await f.apiKeys.create(f.user.id, { name: "w", scope: "write" });
    const put = (path: string, body: Buffer, headers: Record<string, string> = {}) =>
      fetch(`${f.origin}${base}/tasks/${path}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/gzip",
          ...headers,
        },
        body: new Uint8Array(body),
      });

    expect((await put("local/missing", await task("local/missing"))).status).toBe(404);
    const wrong = await put("local/two", await task("local/one"));
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toBe("Task name mismatch: local/two");
    const read = await f.apiKeys.create(f.user.id, { name: "r", scope: "read" });
    expect(
      (
        await fetch(`${f.origin}${base}/tasks/local/two`, {
          method: "PUT",
          headers: { authorization: `Bearer ${read.secret}`, "content-type": "application/gzip" },
          body: new Uint8Array(await task("local/two")),
        })
      ).status,
    ).toBe(403);

    const file = await task("local/two");
    const upload = crypto.randomUUID();
    const range = (start: number, end: number) => ({
      "x-upload-id": upload,
      "content-range": `bytes ${start}-${end - 1}/${file.length}`,
    });
    expect((await put("local%2Ftwo", file.subarray(0, 10), range(0, 10))).status).toBe(202);
    const done = await put("local%2Ftwo", file.subarray(10), range(10, file.length));
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.task.taskId).toBe("local/two");
    expect(body.digest).toStartWith("sha256:");
    expect(body.task.registry).toBe(`local/two@${body.digest}`);

    const after = await store.tasks(id);
    expect(after[1]).toEqual(body.task);
    expect(after[1]?.bundleKey).not.toBe(before[1]?.bundleKey);
    expect([after[0], after[2]]).toEqual([before[0], before[2]]);
    const instruction = execFileSync("tar", [
      "-xOzf",
      join(f.directory, body.task.bundleKey),
      "harbor-task/instruction.md",
    ]).toString();
    expect(instruction).toBe("Write goodbye.txt.\n");
    // Earlier evaluations still name the old bundle.
    const keys = (await f.artifacts.list(`harbor-private/${f.repo.orgId}`)).map((a) => a.key);
    expect(keys).toContain(before[1]?.bundleKey ?? "missing");
    for (const prefix of ["harbor-uploads", "harbor-staging"])
      expect(await f.artifacts.list(prefix)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("replacing is refused for registry benchmarks and while runs are unfinished", async () => {
  const f = await evaluationServer(memoryVault());
  const store = createBenchmarkStore(f.db);
  const put = (path: string, body: Buffer) =>
    f.request(`${f.benchmarks}/${path}`, {
      method: "PUT",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(body),
    });
  try {
    const { benchmark } = await store.start({
      orgId: f.repo.orgId,
      name: "reg/data",
      ref: "latest",
      addedBy: f.user.id,
      strandedBefore: new Date(0),
    });
    await store.finish(benchmark.id, [{ runId: "r", taskId: "reg/one", bundleKey: "k" }]);
    expect((await put("reg/data/tasks/reg/one", await task("reg/one"))).status).toBe(409);
    expect((await put("nope/none/tasks/a/b", await task("a/b"))).status).toBe(404);

    expect(
      (
        await f.request(`${f.benchmarks}/import`, {
          method: "POST",
          headers: { "content-type": "application/gzip" },
          body: new Uint8Array(await dataset()),
        })
      ).status,
    ).toBe(201);
    const credential = async (kind: string) =>
      (
        await (
          await f.request("/api/orgs/avyay/credentials", {
            method: "POST",
            body: JSON.stringify({ name: kind, kind, value: testKey(kind) }),
          })
        ).json()
      ).id;
    const run = await f.request(`${f.benchmarks}/local/sample/evaluations/batches`, {
      method: "POST",
      body: JSON.stringify({
        id: crypto.randomUUID(),
        models: [
          {
            catalogId: "gpt-6-sol",
            credentialId: await credential("openai"),
            harnesses: ["codex"],
          },
        ],
        sandbox: "e2b",
        sandboxCredentialId: await credential("e2b"),
      }),
    });
    expect(run.status).toBe(202);
    const busy = await put("local/sample/tasks/local/two", await task("local/two"));
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toContain("unfinished runs");
  } finally {
    await f.close();
  }
});
