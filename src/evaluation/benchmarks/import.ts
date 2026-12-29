import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { MAX_REGISTRY_TASKS, REGISTRY_REFERENCE } from "../../contracts/harbor-registry.js";
import type { BenchmarkStore } from "../../db/benchmarks.js";
import { UnsafeHarborTaskError } from "../../harbor/tasks/task-safety.js";
import { UnsupportedHarborTaskError } from "../../harbor/tasks/unsupported.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { freezeHarborTask } from "../frozen-tasks.js";
import { indexDataset } from "./import-archive.js";

const named = z.object({
  name: z.string().refine((name) => REGISTRY_REFERENCE.test(name) && !name.includes("@")),
});
const manifest = z.object({ dataset: named, tasks: z.array(named).min(1).max(MAX_REGISTRY_TASKS) });

async function required(root: string, file: string) {
  const info = await stat(join(root, file)).catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!info?.isFile()) throw new BadRequestError(`Missing ${file}`);
  return info;
}
async function config(root: string, file: string) {
  if ((await required(root, file)).size > 65536)
    throw new BadRequestError(`${file} exceeds 64 KiB`);
  const text = await readFile(join(root, file), "utf8");
  try {
    return parse(text);
  } catch {
    throw new BadRequestError(`Invalid TOML in ${file}`);
  }
}

// The API serves concurrent requests, but only one task workspace fits the per-instance budget.
let freezing = false;

export async function importBenchmark(
  parts: string[],
  store: BenchmarkStore,
  artifacts: ArtifactStore,
  orgId: number,
  userId: number,
  env: NodeJS.ProcessEnv,
) {
  return exclusively(artifacts, parts, () =>
    freezeDataset(parts, store, artifacts, orgId, userId, env),
  );
}

/**
 * Runs `work` as this instance's only freeze, or refuses with 429. Discards the upload's parts
 * when done; when refused, only the final part (earlier offsets stay for a retry).
 */
export async function exclusively<T>(
  artifacts: ArtifactStore,
  parts: string[],
  work: () => Promise<T>,
): Promise<T> {
  if (freezing) {
    // Only the final part belongs to this request. Keep earlier offsets for retry.
    await discardBundles(artifacts, parts.slice(-1));
    throw new HttpError(429, "Another import is finishing. Please try again shortly.");
  }
  freezing = true;
  try {
    return await work();
  } finally {
    try {
      await discardBundles(artifacts, parts);
    } finally {
      freezing = false;
    }
  }
}

/**
 * Checks the Harbor task materialized at `directory` (`label` names it in errors, relative to
 * `root`) declares `name`, and freezes it as import does. Returns the frozen task and its archive.
 */
export async function freezeImportedTask(
  root: string,
  label: string,
  name: string,
  bundle: string,
  env: NodeJS.ProcessEnv,
  prefix: string,
) {
  const at = (file: string) => (label ? `${label}/${file}` : file);
  const declared = named.safeParse((await config(root, at("task.toml"))).task);
  if (!declared.success || declared.data.name !== name)
    throw new BadRequestError(`Task name mismatch: ${label || name}`);
  for (const file of ["instruction.md", "tests/test.sh"]) await required(root, at(file));
  try {
    return await freezeHarborTask({ name, directory: join(root, label) }, bundle, env, prefix);
  } catch (error) {
    if (error instanceof UnsafeHarborTaskError || error instanceof UnsupportedHarborTaskError)
      throw new BadRequestError(error.message);
    if (error instanceof Error && "type" in error && error.type === "TrialRefused")
      throw new BadRequestError(`${name}: ${error.message}`);
    throw new BadRequestError(`Could not pack ${name} as a regular Harbor task archive`);
  }
}

async function freezeDataset(
  parts: string[],
  store: BenchmarkStore,
  artifacts: ArtifactStore,
  orgId: number,
  userId: number,
  env: NodeJS.ProcessEnv,
) {
  const attempt = crypto.randomUUID();
  const blocks: string[] = [];
  const written: string[] = [];
  let dataset: string | undefined;
  try {
    const materialize = await indexDataset(
      artifacts,
      parts,
      `harbor-staging/${orgId}/${attempt}`,
      blocks,
    );
    dataset = await mkdtemp(join(tmpdir(), "selfbench-import-"));
    await materialize(dataset);
    const result = manifest.safeParse(await config(dataset, "dataset.toml"));
    if (!result.success)
      throw new BadRequestError(
        `dataset.toml must name a dataset and 1–${MAX_REGISTRY_TASKS} tasks using org/name`,
      );
    const {
      dataset: { name },
      tasks,
    } = result.data;
    const seen = new Set<string>();
    const conflict = new HttpError(409, "This workspace already has a benchmark with that name");
    if (await store.find(orgId, name)) throw conflict;
    const prefix = `harbor-private/${orgId}/${attempt}`;
    const packed = [];
    const bundle = join(dataset, ".bundle");
    for (const task of tasks) {
      const slug = task.name.slice(task.name.indexOf("/") + 1);
      if (seen.has(slug)) throw new BadRequestError(`Repeated task directory: ${slug}`);
      seen.add(slug);
      await materialize(dataset, slug);
      const frozen = await freezeImportedTask(dataset, slug, task.name, bundle, env, prefix);
      written.push(frozen.task.bundleKey);
      await artifacts.putFile(frozen.task.bundleKey, frozen.archive, "application/gzip");
      packed.push(frozen.task);
      await rm(bundle, { recursive: true });
    }
    const benchmark = await store.importPrivate(orgId, userId, name, packed);
    if (!benchmark) throw conflict;
    return benchmark;
  } catch (error) {
    await discardBundles(artifacts, written);
    throw error;
  } finally {
    if (dataset)
      await rm(dataset, { recursive: true, force: true }).catch(() =>
        console.warn("Failed to remove import workspace"),
      );
    await discardBundles(artifacts, blocks);
  }
}

export async function discardBundles(artifacts: ArtifactStore, keys: string[]) {
  for (let i = 0; i < keys.length; i += 8) {
    await Promise.all(
      keys
        .slice(i, i + 8)
        .map((key) =>
          artifacts
            .delete(key)
            .catch(() => console.warn("Failed to delete private benchmark artifact", key)),
        ),
    );
  }
}
