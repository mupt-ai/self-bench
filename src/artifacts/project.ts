import { dirname } from "node:path";
import { Readable } from "node:stream";
import { SNAPSHOT_PATHS } from "../sandbox/gate-bundle.js";
import { readArchive, readEntries } from "./bundle.js";
import type { ArtifactStore } from "./index.js";
import { attemptSnapshot } from "./snapshot-store.js";
import { isInlineCandidate, type TaskFiles, taskFilesFromBundle } from "./task-files.js";

type ProjectStore = Pick<ArtifactStore, "stat" | "openReadByKey" | "getByKey">;

/** A written project is at most 50 MB unpacked (scenario-workspace.ts); repositories are larger. */
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
/** The most file text one response carries; files past it are listed by size alone. */
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

/**
 * The files the agent starts with: the compiled task's `environment/repo.tar.gz`, unpacked.
 * Undefined when the bundle at `key` has none, or one too large to show.
 */
export async function readProject(
  store: ProjectStore,
  key: string,
  taskId: string,
): Promise<TaskFiles | undefined> {
  // An execution bundle sits in its own folder beside the compiled bundle it came from.
  const directory = key.endsWith("/execution-task.tar.gz")
    ? dirname(dirname(key))
    : key.endsWith("/harbor-task.tar.gz")
      ? dirname(key)
      : undefined;
  if (!directory) return undefined;
  let remaining = MAX_TEXT_BYTES;
  const keep = (path: string, size: number) => {
    if (size > remaining || !isInlineCandidate(path, size)) return false;
    remaining -= size;
    return true;
  };
  const snapshot = await attemptSnapshot(store, directory);
  if (snapshot) {
    if (snapshot.sizeBytes > MAX_SNAPSHOT_BYTES) return undefined;
    const files = await readArchive(store, snapshot.key, keep);
    return files && taskFilesFromBundle(files, taskId);
  }
  // Older tasks with services kept the snapshot only inside the compiled bundle.
  const bundle = await readArchive(
    store,
    `${directory}/harbor-task.tar.gz`,
    (path, size) => path === SNAPSHOT_PATHS[0] && size <= MAX_SNAPSHOT_BYTES,
  );
  const inner = bundle?.find((file) => file.path === SNAPSHOT_PATHS[0])?.bytes;
  if (!inner) return undefined;
  return taskFilesFromBundle(await readEntries(Readable.from([inner]), keep), taskId);
}
