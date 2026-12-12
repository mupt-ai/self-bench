import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { receiveBenchmark } from "../src/api/routes/benchmark-upload.js";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { IMPORT_CHUNK_BYTES, PRIVATE_IMPORT_REF } from "../src/contracts/harbor-registry.js";
import { createBenchmarkStore } from "../src/db/benchmarks.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { publishedTask } from "./support/harbor-registry.js";
import { testKey } from "./support/test-key.js";

async function dataset(unsafe = false, omit = "") {
  const archive = pack();
  const tasks = ["one", "two", "three"];
  archive.entry(
    { name: "dataset.toml" },
    `[dataset]\nname="local/sample"\n${tasks.map((t) => `[[tasks]]\nname="local/${t}"`).join("\n")}`,
  );
  for (const slug of tasks) {
    const { files } = publishedTask(`local/${slug}`);
    for (const [path, body] of Object.entries(files))
      if (`${slug}/${path}` !== omit) archive.entry({ name: `${slug}/${path}` }, body);
  }
  if (unsafe) archive.entry({ name: "three/link", type: "symlink", linkname: "../../elsewhere" });
  archive.finalize();
  const chunks = [];
  for await (const chunk of archive) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}

test("private imports are scoped, validated before saving and runnable without automatic failure explanations", async () => {
  const fixture = await evaluationServer(memoryVault());
  const path = fixture.benchmarks;
  const upload = (body: Buffer, headers = {}, user = 1) =>
    fixture.request(
      `${path}/import`,
      {
        method: "POST",
        headers: { "content-type": "application/gzip", ...headers },
        body: new Uint8Array(body),
      },
      user,
    );
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  try {
    const file = await dataset();
    expect((await upload(file, {}, 2)).status).toBe(404);
    expect((await upload(file, { origin: "https://wrong.test" })).status).toBe(403);
    expect((await upload(await dataset(true))).status).toBe(400);
    expect((await upload(Buffer.from("invalid"))).status).toBe(400);
    const missing = await upload(await dataset(false, "two/instruction.md"));
    expect((await missing.json()).error).toBe("Missing two/instruction.md");
    const id = crypto.randomUUID();
    const first = { "x-upload-id": id, "content-range": `bytes 0-9/${file.length}` };
    const last = {
      "x-upload-id": id,
      "content-range": `bytes 10-${file.length - 1}/${file.length}`,
    };
    expect((await upload(file.subarray(10), last)).status).toBe(409);
    expect((await upload(file.subarray(0, 10), first)).status).toBe(202);
    expect((await (await fixture.request(path)).json()).benchmarks).toEqual([]);
    const ready = await upload(file.subarray(10), last);
    expect(ready.status).toBe(201);
    expect((await ready.json()).benchmark).toMatchObject({
      status: "ready",
      ref: PRIVATE_IMPORT_REF,
      tasks: 3,
    });
    expect((await upload(file)).status).toBe(409);
    const base = `${path}/local/sample`;
    expect((await fixture.request(`${base}/tasks`, {}, 2)).status).toBe(404);
    expect((await fixture.request(`${base}/task-files?task=local/one`)).status).toBe(200);
    const bundles = () => fixture.artifacts.list(`harbor-private/${fixture.repo.orgId}`);
    expect(await bundles()).toHaveLength(3);
    expect((await fixture.request(base, { method: "DELETE" })).status).toBe(200);
    expect(await bundles()).toHaveLength(0);
    expect((await upload(file)).status).toBe(201);
    const credential = async (kind: string) =>
      (
        await (
          await fixture.request(
            "/api/orgs/avyay/credentials",
            post({ name: kind, kind, value: testKey(kind) }),
          )
        ).json()
      ).id;
    const run = await fixture.request(
      `${base}/evaluations/batches`,
      post({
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
    );
    expect(run.status).toBe(202);
    const input = fixture.starts[0];
    expect(input?.tasks).toHaveLength(3);
    expect(input?.tasks[0]?.bundleKey).toStartWith(`harbor-private/${fixture.repo.orgId}/`);
    expect(input?.explainFailures).toBeUndefined();
  } finally {
    await fixture.close();
  }
});

test("private chunks resume through shared storage, isolated by member and workspace", async () => {
  const fixture = await evaluationServer(memoryVault());
  try {
    const id = crypto.randomUUID();
    const receive = (start: number, org: number, user: number, body = "abc") => {
      const request = Object.assign(Readable.from([Buffer.from(body)]), {
        headers: {
          "content-length": "3",
          "x-upload-id": id,
          "content-range": `bytes ${start}-${start + 2}/6`,
        },
      });
      return receiveBenchmark(request, org, user, new LocalArtifactStore(fixture.directory));
    };
    expect(await receive(0, 1, 1)).toBeUndefined();
    for (const [org, user] of [
      [2, 1],
      [1, 2],
    ] as const)
      await expect(receive(3, org, user)).rejects.toMatchObject({ status: 409 });
    await expect(receive(2, 1, 1)).rejects.toMatchObject({ status: 409 });
    await expect(receive(3, 1, 1, "ab")).rejects.toMatchObject({ status: 400 });
    await expect(receive(0, 1, 1)).rejects.toMatchObject({ status: 409 });
    expect(await receive(3, 1, 1)).toHaveLength(2);
  } finally {
    await fixture.close();
  }
});

test("late write failures roll back both staging and frozen tasks", async () => {
  const f = await evaluationServer(memoryVault());
  try {
    const put = f.artifacts.putFile.bind(f.artifacts);
    let writes = 0;
    f.artifacts.putFile = async (...args) => {
      const ref = await put(...args);
      if (++writes === 2) throw new Error("lost storage response");
      return ref;
    };
    const result = await f.request(`${f.benchmarks}/import`, {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(await dataset()),
    });
    expect(writes).toBe(2);
    expect(result.status).toBe(503);
    for (const prefix of ["harbor-private", "harbor-uploads", "harbor-staging"])
      expect(await f.artifacts.list(prefix)).toEqual([]);
    expect((await (await f.request(f.benchmarks)).json()).benchmarks).toEqual([]);
  } finally {
    await f.close();
  }
});

test("interleaved tasks and a trailing manifest preserve binary files spanning staging blocks", async () => {
  const f = await evaluationServer(memoryVault());
  try {
    const archive = pack();
    const video = Buffer.alloc(IMPORT_CHUNK_BYTES + 47, 0xff);
    video.write("end", video.length - 3);
    archive.entry({ name: "./one/environment/video.mp4" }, video);
    for (const slug of ["two", "one"]) {
      for (const [path, body] of Object.entries(publishedTask(`local/${slug}`).files))
        archive.entry({ name: `${slug}/${path}` }, body);
    }
    archive.entry(
      { name: "dataset.toml" },
      '[dataset]\nname="local/example"\n[[tasks]]\nname="local/one"\n[[tasks]]\nname="local/two"',
    );
    archive.finalize();
    const chunks = [];
    for await (const chunk of archive) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const upload = (bytes: Buffer) =>
      f.request(`${f.benchmarks}/import`, {
        method: "POST",
        headers: { "content-type": "application/gzip" },
        body: new Uint8Array(bytes),
      });
    for (const bad of [
      gzipSync(raw.subarray(0, raw.length - 1024)),
      gzipSync(gzipSync(raw)),
      gzipSync(raw).subarray(0, -5),
    ])
      expect((await upload(bad)).status).toBe(400);
    const response = await upload(gzipSync(raw));
    expect(response.status).toBe(201);
    const tasks = await createBenchmarkStore(f.db).tasks((await response.json()).benchmark.id);
    expect(tasks.map((t) => t.taskId)).toEqual(["local/one", "local/two"]);
    const key = tasks[0]?.bundleKey;
    if (!key) throw new Error("missing task bundle");
    const bytes = execFileSync(
      "tar",
      ["-xOzf", join(f.directory, key), "harbor-task/environment/video.mp4"],
      { maxBuffer: video.length + 1024 },
    );
    expect(bytes.equals(video)).toBeTrue();
    for (const prefix of ["harbor-uploads", "harbor-staging"])
      expect(await f.artifacts.list(prefix)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("an active import survives another upload and its busy final chunk is retryable", async () => {
  const f = await evaluationServer(memoryVault());
  const file = await dataset();
  const send = (id: string, start: number, end: number) =>
    f.request(`${f.benchmarks}/import`, {
      method: "POST",
      headers: {
        "content-type": "application/gzip",
        "x-upload-id": id,
        "content-range": `bytes ${start}-${end - 1}/${file.length}`,
      },
      body: new Uint8Array(file.subarray(start, end)),
    });
  const active = crypto.randomUUID();
  const other = crypto.randomUUID();
  const read = f.artifacts.getByKey.bind(f.artifacts);
  let checked = false;
  f.artifacts.getByKey = async (key) => {
    if (!checked && key.startsWith("harbor-uploads/")) {
      checked = true;
      expect((await send(active, 0, 10)).status).toBe(409);
      expect((await send(other, 0, 10)).status).toBe(202);
      expect((await send(other, 10, file.length)).status).toBe(429);
    }
    return read(key);
  };
  try {
    expect((await send(active, 0, file.length)).status).toBe(201);
    expect(checked).toBeTrue();
    expect((await f.request(`${f.benchmarks}/local/sample`, { method: "DELETE" })).status).toBe(
      200,
    );
    expect((await send(other, 10, file.length)).status).toBe(201);
    expect(await f.artifacts.list("harbor-uploads")).toEqual([]);
  } finally {
    await f.close();
  }
});
