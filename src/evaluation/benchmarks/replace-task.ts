import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import { type TaskLimitEdits, taskLimitChangesSchema } from "../../contracts/task-limits.js";
import type { Benchmark, BenchmarkStore } from "../../db/benchmarks.js";
import type { ConnectedRepo } from "../../db/repos.js";
import type { TaskRecord } from "../../db/tasks.js";
import { explicitLimits, limitsOf } from "../../harnesses/harbor/task-limits.js";
import {
  assertHostSafeTask,
  readTaskConfig,
  UnsafeHarborTaskError,
} from "../../harnesses/harbor/task-safety.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { isRecord } from "../../lib/util.js";
import { discardBundles, exclusively, freezeImportedTask } from "./import.js";
import { indexDataset } from "./import-archive.js";

type Frozen = Awaited<ReturnType<typeof freezeImportedTask>>;

interface Upload {
  /** The .tar.gz's parts, with task.toml at its root. */
  parts: string[];
  artifacts: ArtifactStore;
  orgId: number;
  /** What its task.toml must name it. */
  name: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Checks and freezes one uploaded Harbor task exactly as import freezes each task, stores its
 * bundle at `keyOf`, and has `swap` put it in the old version's place. The new bundle is removed
 * when that fails; the old one always stays, since evaluations that ran it still name it.
 */
async function swapUpload(
  { parts, artifacts, orgId, name, env }: Upload,
  keyOf: (frozen: Frozen) => string,
  swap: (frozen: Frozen) => Promise<boolean>,
  check?: (directory: string) => Promise<void>,
): Promise<Frozen["task"]> {
  return exclusively(artifacts, parts, async () => {
    const attempt = crypto.randomUUID();
    const blocks: string[] = [];
    let written: string | undefined;
    let workspace: string | undefined;
    try {
      const staging = `harbor-staging/${orgId}/${attempt}`;
      const materialize = await indexDataset(artifacts, parts, staging, blocks);
      workspace = await mkdtemp(join(tmpdir(), "selfbench-replace-"));
      const root = join(workspace, "task");
      await materialize(root, ".");
      const bundle = join(workspace, ".bundle");
      const prefix = `harbor-private/${orgId}/${attempt}`;
      const frozen = await freezeImportedTask(root, "", name, bundle, env, prefix);
      await check?.(join(bundle, "harbor-task"));
      written = keyOf(frozen);
      await artifacts.putFile(written, frozen.archive, "application/gzip");
      if (!(await swap(frozen)))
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

/** Replaces one task of a private import. Returns the new frozen task. */
export async function replaceTask(
  parts: string[],
  store: BenchmarkStore,
  artifacts: ArtifactStore,
  benchmark: Benchmark,
  taskId: string,
  env: NodeJS.ProcessEnv,
) {
  return swapUpload(
    { parts, artifacts, orgId: benchmark.orgId, name: taskId, env },
    ({ task }) => task.bundleKey,
    ({ task }) => store.replaceTask(benchmark.id, task),
  );
}

/**
 * Replaces one approved task SelfBench built, in a custom benchmark or a connected repository. The
 * new version gets a run of its own, with its bundle where a compiled task's is, so the task page,
 * evaluations and releases read it as they read any other; `swap` puts it in the old one's place.
 * Returns its run and content digest.
 */
export async function replaceBuiltTask(
  parts: string[],
  artifacts: ArtifactStore,
  repo: Pick<ConnectedRepo, "orgId" | "kind">,
  task: TaskRecord,
  env: NodeJS.ProcessEnv,
  swap: (version: {
    runId: string;
    bundleKey: string;
    limits?: TaskLimitEdits;
  }) => Promise<boolean>,
): Promise<{ runId: string; digest: string }> {
  const runId = `upload-${crypto.randomUUID()}`;
  const bundleKey = `runs/${runId}/verify/${task.candidateId}/harbor-task.tar.gz`;
  let limits: TaskLimitEdits | undefined;
  const frozen = await swapUpload(
    { parts, artifacts, orgId: repo.orgId, name: `selfbench/${task.taskId}`, env },
    () => bundleKey,
    () => swap({ runId, bundleKey, ...(limits ? { limits } : {}) }),
    async (directory) => {
      limits = await checkBuiltTask(directory, repo, task, env);
    },
  );
  return { runId, digest: frozen.runId.slice("harbor:".length) };
}

/**
 * What a trial of a built task would refuse, refused now. It also may not start from the old
 * version's images, as execution-task.tar.gz does: they hold the old files, so edits would be lost.
 * `directory` is a scratch copy of the stored task: the check rewrites its task.toml. Returns the
 * limits that file says, or nothing for one from before task.toml said them.
 */
async function checkBuiltTask(
  directory: string,
  repo: Pick<ConnectedRepo, "kind">,
  task: TaskRecord,
  env: NodeJS.ProcessEnv,
): Promise<TaskLimitEdits | undefined> {
  const config = await readTaskConfig(directory);
  const { metadata } = config;
  if (repo.kind === "github" && isRecord(metadata) && metadata.greenfield)
    throw new BadRequestError("Only a custom benchmark's tasks can be greenfield");
  await assertHostSafeTask(directory, env).catch((error) => {
    throw error instanceof UnsafeHarborTaskError ? new BadRequestError(error.message) : error;
  });
  for (const context of ["environment", "tests"]) {
    const dockerfile = await readFile(join(directory, context, "Dockerfile"), "utf8").catch(
      () => "",
    );
    if (task.images && Object.values(task.images).some((image) => dockerfile.includes(image)))
      throw new BadRequestError(
        `${context}/Dockerfile starts from the current version's image. Edit harbor-task.tar.gz, not execution-task.tar.gz.`,
      );
  }
  if (!explicitLimits(config)) return undefined;
  // Its own times and size already say these; a run is bounded and checked by the row's.
  const stated = limitsOf(config);
  const { agentMinutes, testMinutes } = stated;
  // A file may state its times to the second, so only their range is checked.
  const limits = taskLimitChangesSchema.safeParse({
    ...stated,
    agentMinutes: Math.ceil(agentMinutes),
    testMinutes: Math.ceil(testMinutes),
  });
  if (limits.success) return { ...(limits.data as TaskLimitEdits), agentMinutes, testMinutes };
  const [issue] = limits.error.issues;
  throw new BadRequestError(`task.toml's ${issue?.path.join(".")}: ${issue?.message}`);
}
