import { spawn } from "node:child_process";
import { readSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewSnapshot } from "./index.js";

type Entry = { id: string; size: number; path: string };

// Git emits trusted framing followed by the exact bytes of each requested blob.
// One private spool, one copy per object. Repository paths never become OS paths.
export async function withBlobs<T>(
  cwd: string,
  env: NodeJS.ProcessEnv,
  entries: Entry[],
  use: (files: ReviewSnapshot["files"]) => Promise<T>,
) {
  const spool = await open(join(cwd, "review.blobs"), "wx+", 0o600);
  try {
    const objects = new Map(entries.map((e) => [e.id, e.size]));
    await new Promise<void>((resolve, reject) => {
      const git = spawn("git", ["cat-file", "--batch"], {
        cwd,
        env,
        stdio: ["pipe", spool.fd, "ignore"],
        timeout: 240000,
      });
      git.once("error", reject);
      git.once("close", (code) =>
        code === 0 ? resolve() : reject(new Error("Cannot read review blobs")),
      );
      git.stdin?.on("error", () => {}).end(`${[...objects.keys()].join("\n")}\n`);
    });
    const offsets = new Map<string, number>();
    let cursor = 0;
    for (const [id, size] of objects) {
      const header = `${id} blob ${size}\n`;
      const bytes = Buffer.alloc(header.length);
      if (
        (await spool.read(bytes, 0, bytes.length, cursor)).bytesRead !== bytes.length ||
        bytes.toString() !== header
      )
        throw new Error("Invalid review blob");
      offsets.set(id, cursor + header.length);
      cursor += header.length + size + 1;
    }
    const names = new Map(entries.map((e) => [e.path, e]));
    if ((await spool.stat()).size !== cursor || names.size !== entries.length)
      throw new Error("Invalid review tree");
    function read({ id, size }: Entry) {
      const offset = offsets.get(id);
      if (offset === undefined || spool.fd < 0) throw new Error("Unavailable review blob");
      const data = Buffer.allocUnsafe(size);
      let start = 0;
      while (start < size) {
        const count = readSync(spool.fd, data, start, size - start, offset + start);
        if (!count) throw new Error("Truncated review blob");
        start += count;
      }
      return data;
    }
    return await use({
      size: names.size,
      keys: () => names.keys(),
      has: (path) => names.has(path),
      get(path) {
        const entry = names.get(path);
        return entry && read(entry);
      },
      *[Symbol.iterator](): Generator<[string, Buffer]> {
        for (const entry of entries) yield [entry.path, read(entry)];
      },
    });
  } finally {
    await spool.close();
  }
}
