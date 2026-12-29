import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import {
  downloadDirectoryViaTar,
  extractTarGz,
  uploadDirectoryViaTar,
} from "../../src/sandbox/task-env/tar-transfer.js";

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

test("sandbox uploads bound the archives held in memory and return permits on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-uploads-"));
  let active = 0;
  let peak = 0;
  const env = {
    async writeFile() {
      peak = Math.max(peak, ++active);
      await Bun.sleep(20);
      active--;
      throw new Error("write failed");
    },
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  try {
    await Bun.write(join(root, "file"), "content");
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => uploadDirectoryViaTar(env, root, "/tests")),
    );
    expect(peak).toBe(4);
    expect(
      results.every((r) => r.status === "rejected" && r.reason.message === "write failed"),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writes that never return free their upload permits for other sandboxes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-hung-upload-"));
  const sandbox = (writeFile: () => Promise<void>) => ({
    writeFile,
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  try {
    await Bun.write(join(root, "file"), "content");
    const hung = Array.from({ length: 4 }, () =>
      uploadDirectoryViaTar(
        sandbox(() => new Promise<void>(() => {})),
        root,
        "/tests",
        { writeLimitMs: 30 },
      ),
    );
    const healthy = uploadDirectoryViaTar(
      sandbox(async () => {}),
      root,
      "/tests",
    );
    const results = await Promise.allSettled(hung);
    expect(results.map((r) => r.status === "rejected" && r.reason.message)).toEqual(
      Array(4).fill("Sandbox upload timed out after 0.03s"),
    );
    await healthy;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an interrupted runtime upload retries just the lost chunk and extracts once", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-upload-"));
  const paths: string[] = [];
  const logs: string[] = [];
  const commands: string[] = [];
  const input = join(root, "source");
  const output = join(root, "agent runtime");
  const data = crypto.getRandomValues(new Uint8Array(32000));
  await Bun.write(join(input, "runtime"), data);
  const env = {
    async writeFile(path: string, content: Buffer | string) {
      paths.push(path);
      await Bun.write(path, content);
      // Dropped acknowledgement: a retry must overwrite, not append.
      if (paths.length === 2) throw new TypeError("fetch failed");
    },
    async exec(command: string) {
      commands.push(command);
      const result = Bun.spawnSync(["bash", "-c", command]);
      return {
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        exitCode: result.exitCode,
      };
    },
  };
  try {
    await uploadDirectoryViaTar(env, input, output, {
      partBytes: 2048,
      onLog: (line) => logs.push(line),
    });
    expect(paths.length).toBeGreaterThan(10);
    expect(paths[1]).toEqual(paths[2]);
    expect(new Set(paths).size).toBe(paths.length - 1);
    expect(logs).toHaveLength(1);
    expect(commands).toHaveLength(1);
    expect((await readFile(join(output, "runtime"))).equals(data)).toBe(true);
    for (const path of paths) expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
