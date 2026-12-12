import type { IncomingMessage } from "node:http";
import type { ArtifactStore } from "../../artifacts/index.js";
import { IMPORT_CHUNK_BYTES, MAX_IMPORT_BYTES } from "../../contracts/harbor-registry.js";
import { discardBundles } from "../../evaluation/benchmarks/import.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";

const expiry = 5 * 60_000;

// Any instance can take the next request. The immutable parts themselves are the cursor.
export async function receiveBenchmark(
  request: Pick<IncomingMessage, "headers" | typeof Symbol.asyncIterator>,
  orgId: number,
  userId: number,
  artifacts: ArtifactStore,
) {
  const length = Number(request.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 1 || length > IMPORT_CHUNK_BYTES)
    throw new HttpError(413, "Expected a chunk of at most 8 MiB");
  const id = request.headers["x-upload-id"] ?? crypto.randomUUID();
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
    !/^[a-f0-9-]{36}$/.test(id) ||
    (total > length && !request.headers["x-upload-id"])
  )
    throw new BadRequestError("Invalid upload range");
  const prefix = `harbor-uploads/${orgId}/${userId}/${id}/${total}`;
  const parts = await artifacts.list(prefix);
  const keys: string[] = [];
  const interrupted = new HttpError(409, "Upload interrupted. Choose the file again.");
  // A fresh upload gets a fresh client UUID. Never sweep a member's other active uploads.
  if (!start && parts.length) throw interrupted;
  if (start) {
    let offset = 0;
    for (const part of parts.sort((a, b) => a.key.localeCompare(b.key))) {
      if (
        !part.key.startsWith(partPrefix(prefix, offset)) ||
        !part.sizeBytes ||
        part.sizeBytes > IMPORT_CHUNK_BYTES
      )
        throw interrupted;
      keys.push(part.key);
      offset += part.sizeBytes;
    }
    if (offset !== start) throw interrupted;
    if (
      keys.length >= 1024 ||
      parts.every((p) => Date.parse(p.updatedAt ?? "") <= Date.now() - expiry)
    ) {
      await discardBundles(artifacts, keys);
      throw interrupted;
    }
  }
  const bytes = Buffer.allocUnsafe(length);
  let received = 0;
  for await (const chunk of request) {
    if (received + chunk.length > length) throw new BadRequestError("Incomplete upload");
    bytes.set(chunk, received);
    received += chunk.length;
  }
  if (received !== length) throw new BadRequestError("Incomplete upload");
  // Concurrent senders must never roll back each other's writes, including duplicate finals.
  const slot = partPrefix(prefix, start);
  const key = `${slot}${crypto.randomUUID()}`;
  try {
    await artifacts.put(key, bytes, "application/octet-stream");
    const current = await artifacts.list(prefix);
    if (
      current.length !== keys.length + 1 ||
      !current.some((part) => part.key === key) ||
      current.some((part) => part.key !== key && !keys.includes(part.key))
    )
      throw interrupted;
    keys.push(key);
    if (start + length === total) return keys;
    expireTail(artifacts, prefix, key, keys.length);
    return undefined;
  } catch (error) {
    await discardBundles(artifacts, [key]);
    throw error;
  }
}

function partPrefix(prefix: string, start: number) {
  return `${prefix}/${String(start).padStart(10, "0")}-`;
}

function expireTail(artifacts: ArtifactStore, prefix: string, key: string, count: number) {
  // The instance that accepted this part may never see another. Only expire a stalled tail.
  setTimeout(async () => {
    try {
      const current = await artifacts.list(prefix);
      if (
        current.length === count &&
        current.some((p) => p.key === key && Date.parse(p.updatedAt ?? "") <= Date.now() - expiry)
      )
        await discardBundles(
          artifacts,
          current.map((p) => p.key),
        );
    } catch {
      console.warn("Could not expire interrupted benchmark upload");
    }
  }, expiry + 1000).unref();
}
