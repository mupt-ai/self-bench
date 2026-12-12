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
  const owner = `harbor-uploads/${orgId}/${userId}`;
  const session = `${owner}/${id}/${total}`;
  const parts = await artifacts.list(start ? session : owner);
  // Never reuse part keys, even when a client restarts with the same upload id.
  const prefix = start
    ? parts[0]?.key.split("/").slice(0, -1).join("/")
    : `${session}/${crypto.randomUUID()}`;

  const keys: string[] = [];
  const interrupted = new HttpError(409, "Upload interrupted. Choose the file again.");
  if (!prefix) throw interrupted;
  if (!start) {
    await discardBundles(
      artifacts,
      parts.map((part) => part.key),
    );
  } else {
    let offset = 0;
    for (const part of parts.sort((a, b) => a.key.localeCompare(b.key))) {
      if (
        part.key !== partKey(prefix, offset) ||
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
  try {
    const bytes = Buffer.allocUnsafe(length);
    let received = 0;
    for await (const chunk of request) {
      if (received + chunk.length > length) throw new BadRequestError("Incomplete upload");
      bytes.set(chunk, received);
      received += chunk.length;
    }
    if (received !== length) throw new BadRequestError("Incomplete upload");
    const key = partKey(prefix, start);
    keys.push(key);
    await artifacts.put(key, bytes, "application/octet-stream");
    if (start + length === total) return keys;
    expireTail(artifacts, prefix, key, keys.length);
    return undefined;
  } catch (error) {
    await discardBundles(artifacts, keys);
    throw error;
  }
}

function partKey(prefix: string, start: number) {
  return `${prefix}/${String(start).padStart(10, "0")}`;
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
