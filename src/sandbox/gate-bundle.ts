import { createWriteStream } from "node:fs";
import { link, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ArtifactStore } from "../artifacts/index.js";
import type { ArtifactRef } from "../contracts/index.js";
import { runCommand } from "../lib/process.js";

const ENVIRONMENT_SNAPSHOT = "harbor-task/environment/repo.tar.gz";
const TESTS_SNAPSHOT = "harbor-task/tests/repo.tar.gz";

/** Where the compiled bundle keeps its two copies of the repository snapshot. */
export const SNAPSHOT_PATHS = [ENVIRONMENT_SNAPSHOT, TESTS_SNAPSHOT] as const;

/** What a remote Harbor check needs, written next to the compiled bundle. */
export const GATE_TASK_FILE = "gate-task.tar.gz";
export const SNAPSHOT_FILE = "repo.tar.gz";

/**
 * Splits a compiled bundle into the Harbor task without its repository snapshots and the
 * snapshot on its own (both contexts hold the same one). The compiled bundle is unchanged.
 */
export async function splitGateBundle(compiled: string, work: string): Promise<void> {
  const gate = join(work, "gate");
  const snapshot = join(work, "snapshot");
  await mkdir(gate);
  await runCommand("tar", [
    "-xzf",
    compiled,
    "-C",
    gate,
    `--exclude=${ENVIRONMENT_SNAPSHOT}`,
    `--exclude=${TESTS_SNAPSHOT}`,
  ]);
  await runCommand("tar", ["-czf", join(work, GATE_TASK_FILE), "-C", gate, "harbor-task"]);
  await mkdir(snapshot);
  await runCommand("tar", ["-xzf", compiled, "-C", snapshot, ENVIRONMENT_SNAPSHOT]);
  await rename(join(snapshot, ENVIRONMENT_SNAPSHOT), join(work, SNAPSHOT_FILE));
}

/**
 * Puts a split task's snapshot back in both build contexts under `taskDirectory`, giving the
 * compiled bundle's files. The read is verified against the snapshot's digest, and the second
 * context links to the first's copy.
 */
export async function restoreSnapshot(
  store: ArtifactStore,
  snapshot: ArtifactRef,
  taskDirectory: string,
  signal: AbortSignal,
): Promise<void> {
  const [first, second] = [
    join(taskDirectory, "..", ENVIRONMENT_SNAPSHOT),
    join(taskDirectory, "..", TESTS_SNAPSHOT),
  ];
  await pipeline(await store.openRead(snapshot), createWriteStream(first), { signal });
  await link(first, second);
}
