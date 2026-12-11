import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactStore, S3ArtifactStore } from "../src/artifacts/index.js";
import { loadConfig } from "../src/contracts/config/index.js";
import { sha256 } from "../src/lib/hash.js";
import { type FakeS3Server, startFakeS3Server } from "./support/s3-server.js";

const roots: string[] = [];
const servers: FakeS3Server[] = [];
const savedAwsEnv = {
  AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
};

beforeAll(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-access-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret-key";
});

afterEach(async () => {
  await Promise.all([
    ...roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    ...servers.splice(0).map((server) => server.close()),
  ]);
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedAwsEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createTestS3Store(options: { prefix?: string; pageSize?: number } = {}) {
  const server = await startFakeS3Server(
    options.pageSize ? { pageSize: options.pageSize } : undefined,
  );
  servers.push(server);
  const config = loadConfig({
    SELFBENCH_ARTIFACT_BACKEND: "s3",
    SELFBENCH_S3_BUCKET: "private-benchmarks",
    SELFBENCH_S3_PREFIX: options.prefix ?? "selfbench",
    SELFBENCH_S3_REGION: "us-east-1",
    SELFBENCH_S3_ENDPOINT: server.url,
    SELFBENCH_S3_FORCE_PATH_STYLE: "true",
  });
  return createArtifactStore(config.artifact);
}

describe("S3 artifact configuration", () => {
  test("parses S3 settings, strips trailing endpoint slashes, and validates errors", () => {
    const full = loadConfig({
      SELFBENCH_ARTIFACT_BACKEND: "s3",
      SELFBENCH_S3_BUCKET: "  disney-evals  ",
      SELFBENCH_S3_PREFIX: "prod",
      SELFBENCH_S3_REGION: "  us-west-2  ",
      SELFBENCH_S3_ENDPOINT: "https://minio.internal:9000///",
      SELFBENCH_S3_FORCE_PATH_STYLE: "true",
    });
    expect(full.artifact).toEqual({
      kind: "s3",
      bucket: "disney-evals",
      prefix: "prod",
      region: "us-west-2",
      endpoint: "https://minio.internal:9000",
      forcePathStyle: true,
    });

    const minimal = loadConfig({
      SELFBENCH_ARTIFACT_BACKEND: "s3",
      SELFBENCH_S3_BUCKET: "aws-bucket",
    });
    expect(minimal.artifact).toEqual({
      kind: "s3",
      bucket: "aws-bucket",
      prefix: "selfbench",
    });

    expect(() => loadConfig({ SELFBENCH_ARTIFACT_BACKEND: "s3" })).toThrow(
      "SELFBENCH_S3_BUCKET is required for S3",
    );
    expect(() =>
      loadConfig({
        SELFBENCH_ARTIFACT_BACKEND: "s3",
        SELFBENCH_S3_BUCKET: "b",
        SELFBENCH_S3_ENDPOINT: "s3://not-http",
      }),
    ).toThrow("SELFBENCH_S3_ENDPOINT must be a valid HTTP or HTTPS URL");
    expect(() =>
      loadConfig({
        SELFBENCH_ARTIFACT_BACKEND: "s3",
        SELFBENCH_S3_BUCKET: "b",
        SELFBENCH_S3_FORCE_PATH_STYLE: "yes",
      }),
    ).toThrow('SELFBENCH_S3_FORCE_PATH_STYLE must be "true" or "false"');
  });

  test("ignores stale S3 variables when another artifact backend is active", () => {
    expect(
      loadConfig({
        SELFBENCH_ARTIFACT_BACKEND: "local",
        SELFBENCH_S3_ENDPOINT: "not-a-url",
        SELFBENCH_S3_FORCE_PATH_STYLE: "invalid",
      }).artifact.kind,
    ).toBe("local");
  });
});

describe("S3ArtifactStore", () => {
  test("writes create-only content-addressed objects, verifies reads, and deletes", async () => {
    const store = await createTestS3Store();
    const first = await store.put("runs/r1/value.json", Buffer.from("one"), "application/json");
    const repeat = await store.put("runs/r1/value.json", Buffer.from("one"), "application/json");

    expect(first.uri).toBe("s3://private-benchmarks/selfbench/runs/r1/value.json");
    expect(repeat).toEqual(first);
    expect(Buffer.from(await store.get(first)).toString("utf8")).toBe("one");
    expect(Buffer.from((await store.getByKey("runs/r1/value.json")) ?? []).toString("utf8")).toBe(
      "one",
    );
    expect(await store.getByKey("runs/r1/missing.json")).toBeUndefined();
    expect(await store.stat("runs/r1/value.json")).toEqual({
      uri: first.uri,
      sha256: first.sha256,
      sizeBytes: 3,
    });
    expect(await store.stat("runs/r1/missing.json")).toBeUndefined();

    await expect(
      store.put("runs/r1/value.json", Buffer.from("two"), "application/json"),
    ).rejects.toThrow("different contents");

    await store.delete("runs/r1/value.json");
    await store.delete("runs/r1/value.json");
    expect(await store.stat("runs/r1/value.json")).toBeUndefined();
  });

  test("uploads file snapshots, streams verified reads, and handles ranged offsets", async () => {
    const store = await createTestS3Store();
    const root = await mkdtemp(join(tmpdir(), "selfbench-s3-"));
    roots.push(root);
    const source = join(root, "archive.tar.gz");
    await writeFile(source, Buffer.from("streamed archive"));

    const first = await store.putFile("runs/r1/export.tar.gz", source, "application/gzip");
    const repeat = await store.putFile("runs/r1/export.tar.gz", source, "application/gzip");
    await writeFile(source, Buffer.from("mutated source"));

    expect(repeat).toEqual(first);
    const chunks: Buffer[] = [];
    for await (const chunk of await store.openRead(first)) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString("utf8")).toBe("streamed archive");

    await expect(store.openRead({ ...first, sizeBytes: first.sizeBytes + 1 })).rejects.toThrow(
      "integrity check failed",
    );
    await expect(
      store.putFile("runs/r1/export.tar.gz", source, "application/gzip"),
    ).rejects.toThrow("different contents");

    // Partial read from offset and past-EOF offset (used by live log streaming).
    const tailChunks: Buffer[] = [];
    const partial = await store.openReadByKey("runs/r1/export.tar.gz", { start: 9 });
    expect(partial).toBeDefined();
    for await (const chunk of partial ?? []) tailChunks.push(Buffer.from(chunk));
    expect(Buffer.concat(tailChunks).toString("utf8")).toBe("archive");

    const eofChunks: Buffer[] = [];
    const eof = await store.openReadByKey("runs/r1/export.tar.gz", { start: 100 });
    expect(eof).toBeDefined();
    for await (const chunk of eof ?? []) eofChunks.push(Buffer.from(chunk));
    expect(Buffer.concat(eofChunks).byteLength).toBe(0);
    expect(await store.openReadByKey("runs/r1/missing.log")).toBeUndefined();
  });

  test("issues working presigned read and create-only write URLs without SDK checksums", async () => {
    const store = await createTestS3Store();
    const payload = Buffer.from("sandbox output payload");
    const digest = sha256(payload);
    const signed = await store.signedWriteUrl?.(
      "runs/r1/job/out.bin",
      { sha256: digest, contentType: "application/octet-stream" },
      60_000,
    );
    expect(signed).toBeDefined();
    if (!signed) throw new Error("expected signed write URL");
    const parsedUrl = new URL(signed.url);
    expect(parsedUrl.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-type;host;if-none-match;x-amz-meta-sha256",
    );
    expect(parsedUrl.searchParams.has("x-amz-sdk-checksum-algorithm")).toBe(false);

    const firstPut = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: payload,
    });
    expect(firstPut.status).toBe(200);
    // Retried upload to the same key gets 412 (which CallbackClient treats as idempotent).
    const secondPut = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: payload,
    });
    expect(secondPut.status).toBe(412);

    const stat = await store.stat("runs/r1/job/out.bin");
    expect(stat).toEqual({
      uri: "s3://private-benchmarks/selfbench/runs/r1/job/out.bin",
      sha256: digest,
      sizeBytes: payload.byteLength,
    });
    if (!stat) throw new Error("expected uploaded artifact stat");
    const readUrl = await store.signedReadUrl?.(
      { ...stat, contentType: "application/octet-stream" },
      60_000,
    );
    expect(readUrl).toBeDefined();
    if (!readUrl) throw new Error("expected signed read URL");
    const downloaded = await fetch(readUrl);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe("sandbox output payload");
  });

  test("paginates list and folders and preserves metadata on server-side copy", async () => {
    const store = await createTestS3Store({ pageSize: 2 });
    for (const key of [
      "runs/c/file.txt",
      "runs/a/sub/one.txt",
      "runs/b/two.txt",
      "runs/note.txt",
    ]) {
      await store.put(key, Buffer.from(key), "text/plain");
    }

    expect((await store.list("runs")).map((entry) => entry.key)).toEqual([
      "runs/a/sub/one.txt",
      "runs/b/two.txt",
      "runs/c/file.txt",
      "runs/note.txt",
    ]);
    expect(await store.folders("runs")).toEqual(["a", "b", "c"]);
    expect(await store.folders("missing")).toEqual([]);

    const copied = await store.copy("runs/b/two.txt", "runs/b/copy.txt");
    expect(copied.uri).toBe("s3://private-benchmarks/selfbench/runs/b/copy.txt");
    expect(await store.copy("runs/b/two.txt", "runs/b/copy.txt")).toEqual(copied);
    await expect(store.copy("runs/a/sub/one.txt", "runs/b/copy.txt")).rejects.toThrow(
      "different contents",
    );
    await expect(store.copy("runs/missing.txt", "runs/other.txt")).rejects.toThrow(
      "no artifact to copy",
    );
  });

  test("rejects references outside the configured bucket/prefix and unsafe keys", async () => {
    const store = new S3ArtifactStore({
      bucket: "private-benchmarks",
      prefix: "selfbench",
      region: "us-east-1",
    });
    const ref = (uri: string) => ({
      uri,
      sha256: "a".repeat(64),
      sizeBytes: 1,
      contentType: "application/json",
    });

    await expect(store.get(ref("gs://private-benchmarks/selfbench/a.json"))).rejects.toThrow(
      "S3 artifact store cannot read",
    );
    await expect(store.get(ref("s3://other-bucket/selfbench/a.json"))).rejects.toThrow(
      "outside configured bucket",
    );
    await expect(store.get(ref("s3://private-benchmarks/unrelated/a.json"))).rejects.toThrow(
      "outside configured bucket",
    );
    await expect(
      store.get(ref("s3://private-benchmarks/selfbench/../unrelated/a.json")),
    ).rejects.toThrow("unsafe");
    await expect(store.put("../escape", Buffer.from("x"), "text/plain")).rejects.toThrow("unsafe");
    expect(
      () =>
        new S3ArtifactStore({
          bucket: "private-benchmarks",
          prefix: "a//b",
          region: "us-east-1",
        }),
    ).toThrow("unsafe");
    expect(() =>
      loadConfig({
        SELFBENCH_ARTIFACT_BACKEND: "s3",
        SELFBENCH_S3_BUCKET: "private-benchmarks",
        SELFBENCH_S3_PREFIX: "a/../b",
      }),
    ).toThrow("unsafe");
  });
});
