import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { Benchmark, BenchmarkStore } from "../../db/benchmarks.js";
import { HttpError } from "../../lib/http-error.js";
import { discardBundles, exclusively, freezeImportedTask } from "./import.js";
import { indexDataset } from "./import-archive.js";

/**
 * Replaces one task of a private import with the Harbor task uploaded in `parts` (a .tar.gz
 * with task.toml at its root), checked and frozen exactly as import freezes each task. The
 * task's old bundle stays: evaluations that ran it still name it. Returns the new frozen task.
 */
export async function replaceTask(
  parts: string[],
  store: BenchmarkStore,
  artifacts: ArtifactStore,
  benchmark: Benchmark,
  taskId: string,
  env: NodeJS.ProcessEnv,
) {
  return exclusively(artifacts, parts, async () => {
    const attempt = crypto.randomUUID();
    const blocks: string[] = [];
    let written: string | undefined;
    let workspace: string | undefined;
    try {
      const materialize = await indexDataset(
        artifacts,
        parts,
        `harbor-staging/${benchmark.orgId}/${attempt}`,
        blocks,
      );
      workspace = await mkdtemp(join(tmpdir(), "selfbench-replace-"));
      const root = join(workspace, "task");
      await materialize(root, ".");
      const frozen = await freezeImportedTask(
        root,
        "",
        taskId,
        join(workspace, ".bundle"),
        env,
        `harbor-private/${benchmark.orgId}/${attempt}`,
      );
      written = frozen.task.bundleKey;
      await artifacts.putFile(written, frozen.archive, "application/gzip");
      const replaced = await store.replaceTask(benchmark.id, frozen.task);
      if (!replaced)
        throw new HttpError(409, "Benchmark changed during replacement. Refresh and try again.");
      return frozen.task;
    } catch (error) {
      if (written) await discardBundles(artifacts, [written]);
      throw error;
    } finally {
      if (workspace)
        await rm(workspace, { recursive: true, force: true }).catch(() =>
          console.warn("Failed to remove replacement workspace"),
        );
      await discardBundles(artifacts, blocks);
    }
  });
}
