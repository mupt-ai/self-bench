import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gunzip, gzipSync } from "node:zlib";
import { extract, pack } from "tar-stream";
import { shellQuote, withinTime } from "../../lib/util.js";
import type { TaskEnvironment } from "./types.js";

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 10_000;
/** For each step of a download, so a sandbox that stopped answering can't hold its trial. */
const DOWNLOAD_STEP_MS = 5 * 60_000;

/** Packs a local directory tree into a gzipped tar buffer (regular files only, preserving modes). */
async function packDirectoryTarGz(localDir: string): Promise<Buffer> {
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
  const tar = await new Promise<Buffer>((resolve, reject) => {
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
  return gzipSync(tar);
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

/** Uploads a local directory into `remoteDir` via a single temp tarball + `tar -xzf`. */
export async function uploadDirectoryViaTar(
  env: Pick<TaskEnvironment, "writeFile" | "exec">,
  localDir: string,
  remoteDir: string,
): Promise<void> {
  const archive = await packDirectoryTarGz(localDir);
  const remoteTar = `/tmp/.selfbench-up-${crypto.randomUUID()}.tar.gz`;
  await env.writeFile(remoteTar, archive);
  const res = await env.exec(
    `mkdir -p ${shellQuote(remoteDir)} && tar -xzf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)} && rm -f ${shellQuote(remoteTar)}`,
    { user: "root" },
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed to extract upload into ${remoteDir}: ${res.stderr || res.stdout}`);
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
    { user: "root", timeoutMs: DOWNLOAD_STEP_MS },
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
      const bytes = await withinTime(env.readFile(remoteTar), DOWNLOAD_STEP_MS);
      if (bytes) await extractTarGz(bytes, localDir, maxBytes);
    });
  } finally {
    await env
      .exec(`rm -f ${shellQuote(remoteTar)}`, { user: "root", timeoutMs: 60_000 })
      .catch(() => undefined);
  }
}
