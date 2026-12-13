import { mkdir, open } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { Parser } from "tar";
import type { ArtifactStore } from "../../artifacts/index.js";
import { IMPORT_CHUNK_BYTES as BLOCK } from "../../contracts/harbor-registry.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";

interface Entry {
  path: string;
  offset: number;
  size: number;
  directory: boolean;
  mode: number;
}
const invalid = () =>
  new BadRequestError(
    "Expected a regular .tar.gz with dataset.toml and a directory for each listed task at its root",
  );

// The manifest can be last, and tasks can be interleaved. Index payloads in fixed-size
// private objects, never a local tar or one storage request per tiny file.
export async function indexDataset(
  artifacts: ArtifactStore,
  parts: string[],
  prefix: string,
  blocks: string[],
) {
  const entries = new Map<string, Entry>();
  const directories = new Set<string>();
  let ended = false;
  let payload = 0;
  let expanded = 0;
  let pending = Buffer.allocUnsafe(BLOCK);
  let used = 0;
  const full: Buffer[] = [];
  const parser = new Parser({
    strict: true,
    maxMetaEntrySize: 65536,
    onReadEntry(entry) {
      const directory = entry.type === "Directory";
      const path = posix.normalize(entry.path).replace(/\/$/, "");
      if (
        (!directory && entry.type !== "File" && entry.type !== "OldFile") ||
        entry.path.startsWith("/") ||
        entry.path.split("/").includes("..") ||
        /[\p{Cc}\\]/u.test(entry.path) ||
        entry.path.length > 1024 ||
        path.split("/").some((part) => Buffer.byteLength(part) > 255) ||
        (!directory && directories.has(path)) ||
        (!directory && path === ".") ||
        entries.has(path) ||
        entries.size >= 20000 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        throw invalid();
      for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
        if (entries.get(parent)?.directory === false) throw invalid();
        if (directories.has(parent)) break;
        directories.add(parent);
        if (directories.size > 20000) throw invalid();
      }
      entries.set(path, {
        path,
        offset: payload,
        size: entry.size,
        directory,
        mode: entry.mode && entry.mode & 0o111 ? 0o755 : 0o644,
      });
      entry.on("data", (data: Buffer) => {
        payload += data.length;
        while (data.length) {
          const n = data.copy(pending, used);
          used += n;
          data = data.subarray(n);
          if (used === BLOCK) {
            full.push(pending);
            pending = Buffer.allocUnsafe(BLOCK);
            used = 0;
          }
        }
      });
    },
  });
  parser.on("eof", () => {
    ended = true;
  });
  parser.on("ignoredEntry", () => {
    throw invalid();
  });
  parser.on("error", () => {
    throw invalid();
  });
  async function* input() {
    for (const key of parts) {
      const bytes = await artifacts.getByKey(key);
      if (!bytes) throw new HttpError(409, "Upload interrupted. Choose the file again.");
      for (let i = 0; i < bytes.length; i += 16384) yield bytes.subarray(i, i + 16384);
    }
  }
  async function flush(bytes: Buffer) {
    const key = `${prefix}/${blocks.length}`;
    blocks.push(key);
    await artifacts.put(key, bytes, "application/octet-stream");
  }
  await pipeline(input(), createGunzip(), async (source) => {
    let initial = Buffer.alloc(0);
    for await (const data of source) {
      expanded += data.length;
      if (expanded > 4 * 1024 ** 3)
        throw new HttpError(413, "Dataset exceeds the unpacked size limit");
      let bytes: Buffer = data;
      if (initial.length < 4) {
        initial = Buffer.concat([initial, bytes]);
        if (initial.length < 4) continue;
        // Parser auto-detects gzip/zstd; never let it expand a second layer.
        if (initial.readUInt16BE() === 0x1f8b || initial.readUInt32BE() === 0x28b52ffd)
          throw invalid();
        bytes = initial;
      }
      // Do not feed padding back into Parser: it retains everything after EOF.
      if (!ended) parser.write(bytes);
      for (const block of full) await flush(block);
      full.length = 0;
    }
    parser.end();
    if (!ended) throw invalid();
    if (used) await flush(pending.subarray(0, used));
  }).catch((error) => {
    if (error instanceof Error && "code" in error && String(error.code).startsWith("Z_"))
      throw invalid();
    throw error;
  });
  let cached = -1;
  let buffer: Uint8Array;
  return async function materialize(root: string, slug?: string) {
    let size = 0;
    for (const entry of entries.values()) {
      // `.` is an archive holding one task at its root (replaceTask).
      if (slug === ".") {
        if (entry.path === ".") continue;
      } else if (slug ? !entry.path.startsWith(`${slug}/`) : entry.path !== "dataset.toml")
        continue;
      size += entry.size;
      if (size > 256 * 1024 ** 2) throw new HttpError(413, "Unpacked task exceeds 256 MiB");
      if (!slug && size > 65536) throw new BadRequestError("dataset.toml exceeds 64 KiB");
      const path = join(root, entry.path);
      await mkdir(entry.directory ? path : dirname(path), { recursive: true });
      if (entry.directory) continue;
      const file = await open(path, "wx", entry.mode);
      try {
        const end = entry.offset + entry.size;
        for (let at = entry.offset; at < end; ) {
          const index = Math.floor(at / BLOCK);
          if (index !== cached) {
            const key = blocks[index];
            const bytes = key && (await artifacts.getByKey(key));
            if (!bytes) throw invalid();
            cached = index;
            buffer = bytes;
          }
          const slice = buffer.subarray(at % BLOCK, (at % BLOCK) + end - at);
          if (!slice.length) throw invalid();
          await file.writeFile(slice);
          at += slice.length;
        }
      } finally {
        await file.close();
      }
    }
  };
}
