import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ArtifactStore } from "../artifacts/index.js";
import type { ArtifactRef } from "../contracts/index.js";
import { extractRegularArchive } from "../lib/archive.js";

/**
 * Unpacks a Harbor task bundle under `root`. Full bundles run to hundreds of MB and Cloud Run's
 * /tmp is memory: the archive is streamed to disk rather than buffered, and dropped once unpacked.
 */
export async function unpackTask(
  store: ArtifactStore,
  bundle: ArtifactRef,
  root: string,
  signal: AbortSignal,
): Promise<string> {
  const archive = join(root, "task.tar.gz");
  await pipeline(await store.openRead(bundle), createWriteStream(archive), { signal });
  await extractRegularArchive(archive, root, { signal });
  await rm(archive);
  return join(root, "harbor-task");
}
