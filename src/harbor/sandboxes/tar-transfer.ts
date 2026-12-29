import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import { isTransportFailure } from "../../lib/transport.js";
import { raceAbort, shellQuote } from "../../lib/util.js";
import type { TaskEnvironment } from "./types.js";

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 10_000;

/** Packs a local directory tree into a tar buffer (regular files only, preserving modes). */
async function packDirectoryTar(localDir: string): Promise<Buffer> {
  const entries: Array<{ name: string; content: Buffer; mode: number }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const children = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const child of children) {
      const full = join(dir, child.name);
      const stats = await lstat(full).catch(() => undefined);
      if (!stats || stats.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${child.name}` : child.name;
      if (stats.isDirectory()) {
        await walk(full, rel);
      } else if (stats.isFile()) {
        entries.push({ name: rel, content: await readFile(full), mode: stats.mode & 0o777 });
      }
    }
  };
  await walk(localDir, "");
  return await new Promise<Buffer>((resolve, reject) => {
    const packer = pack();
    const chunks: Buffer[] = [];
    packer.on("data", (chunk: Buffer) => chunks.push(chunk));
    packer.on("error", reject);
    packer.on("end", () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      packer.entry(
        { name: entry.name, size: entry.content.byteLength, mode: entry.mode || 0o644 },
        entry.content,
      );
    }
    packer.finalize();
  });
}

function safeTarget(root: string, name: string): string | undefined {
  if (!name || name.includes("\0") || isAbsolute(name)) return undefined;
  const cleaned = normalize(name).replace(/^(\.\/)+/, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) {
    return undefined;
  }
  const resolved = join(root, cleaned);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return resolved;
}

// A burst of finished sandboxes must not expand every archive in memory at once. Hold the
// permit through disk writes, not just decompression: tar entries still reference the buffer.
const compress = promisify(gzip);
const decompress = promisify(gunzip);
function permits(available: number) {
  const waiting: Array<() => void> = [];
  return async (run: () => Promise<void>): Promise<void> => {
    if (available > 0) available--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else available++;
    }
  };
}

// Providers return entire archives. Bound compressed buffers too, with room to overlap
// network reads and extraction. Never hold a permit while the sandbox produces its archive.
const withDownload = permits(4);
const withExtraction = permits(2);
// Every file, the tar and its compressed copy are all in memory until the last part is sent.
const withUpload = permits(4);
// A hung sandbox must not keep its permit, and block every other upload, for the rest of its trial.
const WRITE_LIMIT_MS = 10 * 60_000;

/** Extracts a gzipped tar buffer into `localDir`, rejecting path traversal and symlinks. */
export async function extractTarGz(
  compressed: Buffer,
  localDir: string,
  maxBytes = DEFAULT_MAX_BYTES,
): Promise<void> {
  await withExtraction(async () => {
    const tar = await decompress(compressed, {
      chunkSize: 256 * 1024,
      maxOutputLength: maxBytes + 1024 * 1024,
    });
    await extractTar(tar, localDir, maxBytes);
  });
}

async function extractTar(tar: Buffer, localDir: string, maxBytes: number): Promise<void> {
  await mkdir(localDir, { recursive: true });
  let totalBytes = 0;
  let files = 0;
  const extractor = extract();
  await new Promise<void>((resolve, reject) => {
    extractor.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          stream.destroy(new Error(`Archive exceeds ${maxBytes} byte transfer limit`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => {
        if (header.type !== "file") {
          next();
          return;
        }
        files += 1;
        if (files > MAX_FILES) {
          next(new Error(`Archive exceeds ${MAX_FILES} file limit`));
          return;
        }
        const target = safeTarget(localDir, header.name);
        if (!target) {
          next();
          return;
        }
        mkdir(dirname(target), { recursive: true })
          .then(() =>
            writeFile(
              target,
              chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks),
              {
                mode: header.mode ?? 0o644,
              },
            ),
          )
          .then(() => next(), next);
      });
    });
    extractor.on("finish", resolve);
    extractor.on("error", reject);
    Readable.from(tar).pipe(extractor);
  });
}

/** Large runtime archives can exceed a single E2B request's time budget. Transfer in order,
 * retrying only the dropped part. Never replay the extraction or any agent command. */
export async function uploadDirectoryViaTar(
  env: Pick<TaskEnvironment, "writeFile" | "exec">,
  localDir: string,
  remoteDir: string,
  options?: { partBytes?: number; writeLimitMs?: number; onLog?: (line: string) => void },
): Promise<void> {
  const limitMs = options?.writeLimitMs ?? WRITE_LIMIT_MS;
  const write = async (path: string, bytes: Buffer): Promise<void> => {
    const limit = AbortSignal.timeout(limitMs);
    await raceAbort(env.writeFile(path, bytes), limit).catch((cause) => {
      if (!limit.aborted) throw cause;
      throw new Error(`Sandbox upload timed out after ${limitMs / 1000}s`, { cause });
    });
  };
  const prefix = `/tmp/.selfbench-up-${crypto.randomUUID()}`;
  const parts: string[] = [];
  try {
    await withUpload(async () => {
      const archive = await compress(await packDirectoryTar(localDir));
      const size = options?.partBytes ?? archive.length;
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid upload part size");
      for (let offset = 0; offset < archive.length; offset += size) {
        const path = `${prefix}.${parts.length}`;
        parts.push(path);
        const bytes = archive.subarray(offset, offset + size);
        await write(path, bytes).catch(async (error) => {
          if (!options?.partBytes || !isTransportFailure(error)) throw error;
          options.onLog?.(`Sandbox upload interrupted at byte ${offset}; retrying this part`);
          await write(path, bytes);
        });
      }
    });
    const files = parts.map(shellQuote).join(" ");
    const extract = parts.length === 1 ? `tar -xzf ${files}` : `cat ${files} | tar -xzf -`;
    const res = await env.exec(
      `mkdir -p ${shellQuote(remoteDir)} && ${extract} -C ${shellQuote(remoteDir)} && rm -f ${files}`,
      { user: "root" },
    );
    if (res.exitCode !== 0)
      throw new Error(`Failed to extract upload into ${remoteDir}: ${res.stderr || res.stdout}`);
  } catch (error) {
    await env
      .exec(`rm -f ${parts.map(shellQuote).join(" ")}`, { user: "root", timeoutMs: 5000 })
      .catch(() => undefined);
    throw error;
  }
}

/** Downloads `remoteDir` into `localDir` via `tar -czf` + `readFile`. */
export async function downloadDirectoryViaTar(
  env: Pick<TaskEnvironment, "readFile" | "exec">,
  remoteDir: string,
  localDir: string,
  maxBytes = DEFAULT_MAX_BYTES,
): Promise<void> {
  const remoteTar = `/tmp/.selfbench-down-${crypto.randomUUID()}.tar.gz`;
  const check = await env.exec(
    `if [ -d ${shellQuote(remoteDir)} ]; then tar -czf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)} .; else exit 42; fi`,
    { user: "root" },
  );
  if (check.exitCode === 42) {
    await mkdir(localDir, { recursive: true });
    return;
  }
  if (check.exitCode !== 0) {
    throw new Error(`Failed to archive ${remoteDir}: ${check.stderr || check.stdout}`);
  }
  try {
    await withDownload(async () => {
      const read = () => env.readFile(remoteTar);
      const bytes = await read().catch((error) => {
        if (!isTransportFailure(error)) throw error;
        return read();
      });
      // The archive was just written, so not finding it is a failure, not an empty folder.
      if (!bytes) throw new Error(`Could not download ${remoteDir}`);
      await extractTarGz(bytes, localDir, maxBytes);
    });
  } finally {
    await env.exec(`rm -f ${shellQuote(remoteTar)}`, { user: "root" }).catch(() => undefined);
  }
}
