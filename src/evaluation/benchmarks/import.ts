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

async function config(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 65536)
    throw new BadRequestError("Expected a TOML file of at most 64 KiB");
  return parse(await readFile(path, "utf8"));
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
    const {
      dataset: { name },
      tasks,
    } = manifest.parse(await config(join(dataset, "dataset.toml")));
    const seen = new Set<string>();
    const packages = [];
    for (const task of tasks) {
      const slug = task.name.slice(task.name.indexOf("/") + 1);
      if (seen.has(slug)) throw new BadRequestError(`Repeated task directory: ${slug}`);
      seen.add(slug);
      const directory = join(dataset, slug);
      const declared = named.parse((await config(join(directory, "task.toml"))).task);
      if (declared.name !== task.name) throw new BadRequestError(`Task name mismatch: ${slug}`);
      for (const file of ["instruction.md", "tests/test.sh"])
        if (!(await stat(join(directory, file))).isFile())
          throw new BadRequestError(`Missing ${slug}/${file}`);
      packages.push({ name: task.name, directory });
    }
    return { name, packages };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new BadRequestError(
      "Expected a regular .tar.gz with dataset.toml and a directory for each listed task at its root",
    );
  }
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
    const packed = [];
    for (const task of packages) {
      try {
        packed.push(
          await freezeHarborTask(
            task,
            join(root, `b${packed.length}`),
            env,
            `harbor-private/${orgId}`,
          ),
        );
      } catch {
        throw new BadRequestError(`${task.name} failed Harbor task safety or bundle checks`);
      }
    }
    for (const { task, archive } of packed)
      await artifacts.putFile(task.bundleKey, archive, "application/gzip");
    const benchmark = await store.importPrivate(
      orgId,
      userId,
      name,
      packed.map((entry) => entry.task),
    );
    if (!benchmark) throw conflict;
    return benchmark;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
