import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { gzipSync } from "fflate";
import { extract, pack } from "tar-stream";
import {
  MAX_DOC_ARCHIVE_BYTES,
  MAX_DOC_BYTES,
  MAX_DOC_FILE_BYTES,
  MAX_DOC_FILES,
  safeDocsPath,
} from "../contracts/docs-checks.js";

export async function packDocs(files: ReadonlyMap<string, Buffer>) {
  const archive = pack();
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) =>
    archive.on("end", resolve).on("error", reject),
  );
  for (const [name, data] of files) archive.entry({ name, mtime: new Date(0), mode: 0o644 }, data);
  archive.finalize();
  await done;
  // Native gzip differs between the Bun API and Node CLI. Use one deterministic encoder.
  return Buffer.from(gzipSync(Buffer.concat(chunks), { mtime: 0 }));
}

const invalid = () =>
  new Error("Invalid documentation archive or selection exceeds the docs limits.");
const unzip = promisify(gunzip);

/** Validate the upload before storing it. Repack only regular files, never client tar metadata. */
export async function validateDocsArchive(
  bytes: Buffer,
): Promise<{ archive: Buffer; fileCount: number }> {
  if (!bytes.length || bytes.length > MAX_DOC_ARCHIVE_BYTES) throw invalid();
  try {
    // Also bound tar headers, path metadata and padding, not just decoded file contents.
    const raw = await unzip(bytes, {
      maxOutputLength: MAX_DOC_BYTES + 4096 * MAX_DOC_FILES + 1024,
    });
    const files = new Map<string, Buffer>();
    let total = 0;
    const archive = extract();
    archive.end(raw);
    for await (const entry of archive) {
      const { name, size = 0, type } = entry.header;
      total += size;
      const valid =
        type === "file" &&
        name.length <= 1024 &&
        safeDocsPath(name) &&
        !files.has(name) &&
        files.size < MAX_DOC_FILES &&
        Number.isSafeInteger(size) &&
        size >= 0 &&
        size <= MAX_DOC_FILE_BYTES &&
        total <= MAX_DOC_BYTES;
      const chunks: Buffer[] = [];
      // Drain even a rejected entry before closing the reader. The whole tar is already bounded.
      for await (const chunk of entry) if (valid) chunks.push(chunk as Buffer);
      if (!valid) throw invalid();
      const data = Buffer.concat(chunks);
      if (data.length !== size) throw invalid();
      files.set(name, data);
    }
    for (const name of files.keys()) {
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
        if (files.has(name.slice(0, i))) throw invalid();
      }
    }
    return { archive: await packDocs(files), fileCount: files.size };
  } catch {
    throw invalid();
  }
}
