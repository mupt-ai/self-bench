import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { IMPORT_CHUNK_BYTES, MAX_IMPORT_BYTES } from "../../contracts/harbor-registry.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";

interface Upload {
  id: string;
  offset: number;
  total: number;
  root: string;
  timer?: NodeJS.Timeout;
}

// One in-flight upload per member per workspace. Only a completed archive reaches the freezer.
const uploads = new Map<string, Upload>();
export async function receiveBenchmark(request: IncomingMessage, orgId: number, userId: number) {
  const length = Number(request.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 1 || length > IMPORT_CHUNK_BYTES)
    throw new HttpError(413, "Expected a chunk of at most 8 MiB");
  const id = request.headers["x-upload-id"] ?? "";
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    request.headers["content-range"] ?? `bytes 0-${length - 1}/${length}`,
  );
  const start = Number(range?.[1]);
  const total = Number(range?.[3]);
  if (
    !range ||
    start + length !== Number(range[2]) + 1 ||
    start + length > total ||
    total > MAX_IMPORT_BYTES ||
    typeof id !== "string" ||
    (total > length && !/^[a-f0-9-]{36}$/.test(id))
  )
    throw new BadRequestError("Invalid upload range");
  const key = `${orgId}:${userId}`;
  let upload = uploads.get(key);
  if (upload && !upload.timer) throw new HttpError(409, "An upload is in progress");
  if (start === 0) {
    const previous = upload;
    upload = { id, offset: 0, total, root: "" };
    uploads.set(key, upload);
    clearTimeout(previous?.timer);
    if (previous) void discard(previous);
  }
  if (!upload || upload.id !== id || upload.offset !== start || upload.total !== total)
    throw new HttpError(409, "Upload interrupted. Choose the file again.");
  clearTimeout(upload.timer);
  delete upload.timer;
  try {
    if (!upload.root) upload.root = await mkdtemp(join(tmpdir(), "selfbench-import-"));
    const output = createWriteStream(join(upload.root, "upload.tar.gz"), { flags: "a" });
    await pipeline(request, output);
    if (output.bytesWritten !== length) throw new BadRequestError("Incomplete upload");
    upload.offset += length;
    if (upload.offset === total) {
      uploads.delete(key);
      return upload.root;
    }
    upload.timer = setTimeout(() => {
      uploads.delete(key);
      void discard(upload);
    }, 5 * 60_000).unref();
    return undefined;
  } catch (error) {
    uploads.delete(key);
    await discard(upload);
    throw error;
  }
}

async function discard(upload: Upload) {
  if (upload.root)
    await rm(upload.root, { recursive: true, force: true }).catch(() =>
      console.warn("Failed to discard interrupted benchmark upload"),
    );
}
