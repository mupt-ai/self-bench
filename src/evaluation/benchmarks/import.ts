import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";

import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { parse } from "smol-toml";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { MAX_REGISTRY_TASKS, REGISTRY_REFERENCE } from "../../contracts/harbor-registry.js";
import type { BenchmarkStore } from "../../db/benchmarks.js";
import { UnsafeHarborTaskError } from "../../harnesses/harbor/task-safety.js";
import { extractRegularArchive } from "../../lib/archive.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { freezeHarborTask } from "../frozen-tasks.js";

const named = z.object({
  name: z.string().refine((name) => REGISTRY_REFERENCE.test(name) && !name.includes("@")),
});
const manifest = z.object({ dataset: named, tasks: z.array(named).min(1).max(MAX_REGISTRY_TASKS) });

function bounded(bytes: number) {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes -= chunk.length;
      if (bytes < 0)
        return done(new HttpError(413, "Dataset exceeds the upload or unpacked size limit"));
      done(null, chunk);
    },
  });
}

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

/** Accept a self-contained dataset, never resolving a package or a path from its manifest. */
async function unpack(root: string) {
  const archive = join(root, "upload.tar");
  const dataset = join(root, "dataset");
  await mkdir(dataset);
  try {
    const gzip = join(root, "upload.tar.gz");
    await pipeline(
      createReadStream(gzip),
      createGunzip(),
      bounded(4 * 1024 ** 3),
      createWriteStream(archive),
    );
    await rm(gzip);
    await extractRegularArchive(archive, dataset, { uncompressed: true });
    await rm(archive);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new BadRequestError(
      "Expected a regular .tar.gz with dataset.toml and a directory for each listed task at its root",
    );
  }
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
  const packages = [];
  for (const task of tasks) {
    const slug = task.name.slice(task.name.indexOf("/") + 1);
    if (seen.has(slug)) throw new BadRequestError(`Repeated task directory: ${slug}`);
    seen.add(slug);
    const directory = join(dataset, slug);
    const declared = named.safeParse((await config(dataset, `${slug}/task.toml`)).task);
    if (!declared.success || declared.data.name !== task.name)
      throw new BadRequestError(`Task name mismatch: ${slug}`);
    for (const file of ["instruction.md", "tests/test.sh"])
      await required(dataset, `${slug}/${file}`);
    packages.push({ name: task.name, directory });
  }
  return { name, packages };
}

export async function importBenchmark(
  root: string,
  store: BenchmarkStore,
  artifacts: ArtifactStore,
  orgId: number,
  userId: number,
  env: NodeJS.ProcessEnv,
) {
  try {
    const { name, packages } = await unpack(root);
    const conflict = new HttpError(409, "This workspace already has a benchmark with that name");
    if (await store.find(orgId, name)) throw conflict;
    const prefix = `harbor-private/${orgId}/${crypto.randomUUID()}`;
    const packed = [];
    for (const task of packages) {
      try {
        packed.push(await freezeHarborTask(task, join(root, `b${packed.length}`), env, prefix));
      } catch (error) {
        if (error instanceof UnsafeHarborTaskError) throw new BadRequestError(error.message);
        if (error instanceof Error && "type" in error && error.type === "TrialRefused")
          throw new BadRequestError(`${task.name}: ${error.message}`);
        throw new BadRequestError(`Could not pack ${task.name} as a regular Harbor task archive`);
      }
    }
    // Each attempt owns a separate prefix, even when two members import identical bytes.
    const written: string[] = [];
    try {
      for (const { task, archive } of packed) {
        written.push(task.bundleKey);
        await artifacts.putFile(task.bundleKey, archive, "application/gzip");
      }
      const benchmark = await store.importPrivate(
        orgId,
        userId,
        name,
        packed.map((entry) => entry.task),
      );
      if (!benchmark) throw conflict;
      return benchmark;
    } catch (error) {
      await discardBundles(artifacts, written);
      throw error;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function discardBundles(artifacts: ArtifactStore, keys: string[]) {
  for (const key of keys)
    await artifacts
      .delete(key)
      .catch(() => console.warn("Failed to delete private benchmark bundle", key));
}
