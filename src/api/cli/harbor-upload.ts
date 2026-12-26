import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { IMPORT_CHUNK_BYTES, MAX_IMPORT_BYTES } from "../../contracts/harbor-registry.js";
import { requestUploadChunk } from "./api-client.js";

/** Send the same bounded gzip chunks as the app. Do not retry non-idempotent chunks. */
export async function uploadHarborArchive(path: string, method: "POST" | "PUT", file: string) {
  // A FIFO could hang the command before we can reject it as not a regular file.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { size, mtimeMs, ctimeMs, isFile } = await handle.stat();
    if (!isFile || size < 1 || size > MAX_IMPORT_BYTES)
      throw new Error("Choose a nonempty .tar.gz file up to 2 GiB");
    const id = randomUUID();
    for (let start = 0; start < size; start += IMPORT_CHUNK_BYTES) {
      const end = Math.min(start + IMPORT_CHUNK_BYTES, size);
      const chunk = new Uint8Array(end - start);
      let read = 0;
      while (read < chunk.length) {
        const { bytesRead } = await handle.read(chunk, read, chunk.length - read, start + read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      const current = await handle.stat();
      if (
        read !== chunk.length ||
        current.size !== size ||
        current.mtimeMs !== mtimeMs ||
        current.ctimeMs !== ctimeMs
      )
        throw new Error("The archive changed during upload; start again with a stable file");
      const { reply, status } = await requestUploadChunk(
        path,
        method,
        chunk,
        id,
        `bytes ${start}-${end - 1}/${size}`,
      );
      if (end === size && status === (method === "POST" ? 201 : 200)) return reply;
      if (end === size || status !== 202 || reply.pending !== true) break;
    }
    throw new Error("SelfBench API returned an unexpected upload receipt");
  } finally {
    await handle.close();
  }
}
