import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { downloadDirectoryViaTar, extractTarGz } from "../../src/sandbox/task-env/tar-transfer.js";

test("queued extractions still run after corrupt and oversized downloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-extract-"));
  try {
    const tar = pack();
    const content = Buffer.alloc(512 * 1024, 65);
    tar.entry({ name: "logs/data" }, content);
    tar.entry({ name: "empty" }, Buffer.alloc(0));
    tar.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tar) chunks.push(chunk);
    const archive = gzipSync(Buffer.concat(chunks));
    const results = await Promise.allSettled([
      extractTarGz(Buffer.from("invalid"), root),
      extractTarGz(archive, root, 1),
      ...[0, 1, 2].map((i) => extractTarGz(archive, join(root, String(i)), content.length)),
    ]);
    expect(results.map((r) => r.status)).toEqual([
      "rejected",
      "rejected",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    for (const i of ["0", "1", "2"]) {
      expect((await readFile(join(root, i, "logs/data"))).equals(content)).toBe(true);
      expect(await readFile(join(root, i, "empty"))).toHaveLength(0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sandbox downloads limit buffered reads and return permits on failure", async () => {
  let active = 0;
  let peak = 0;
  const env = {
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async readFile(): Promise<Buffer> {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      throw new Error("read failed");
    },
  };
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () => downloadDirectoryViaTar(env, "/logs/verifier", "unused")),
  );
  expect(peak).toBe(4);
  expect(results.every((r) => r.status === "rejected" && r.reason.message === "read failed")).toBe(
    true,
  );
});
