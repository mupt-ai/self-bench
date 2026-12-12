import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { PRIVATE_IMPORT_REF } from "../src/contracts/harbor-registry.js";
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
