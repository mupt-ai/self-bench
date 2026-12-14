import type { RegistryDataset } from "../../../../src/contracts/harbor-registry";
import {
  IMPORT_CHUNK_BYTES,
  MAX_IMPORT_BYTES,
  PRIVATE_IMPORT_REF,
} from "../../../../src/contracts/harbor-registry";
import type { TaskFiles } from "../../types";
import { requestJson } from "../api";

export type { RegistryDataset };

/** A Harbor registry dataset the org added (src/db/benchmarks.ts), with how many runs it has. */
export interface Benchmark {
  id: number;
  /** The registry package, `org/name`. */
  name: string;
  ref: string;
  tasks: number;
  runs: number;
  addedAt: string;
  /** A worker downloads and checks its tasks after it is added; `failed` says why in `error`. */
  status: "adding" | "ready" | "failed";
  error?: string;
}

function benchmarksPath(org: string): string {
  return `/api/orgs/${encodeURIComponent(org)}/benchmarks`;
}

export async function fetchBenchmarks(org: string): Promise<Benchmark[]> {
  return (await requestJson<{ benchmarks: Benchmark[] }>(benchmarksPath(org))).benchmarks;
}

/** Harbor registry's public datasets, which the add box searches. */
export async function fetchRegistryDatasets(org: string): Promise<RegistryDataset[]> {
  return (await requestJson<{ datasets: RegistryDataset[] }>(`${benchmarksPath(org)}/registry`))
    .datasets;
}

/** Adds `reference` (`org/name@ref`); a worker then downloads and checks every task. */
export async function addBenchmark(org: string, reference: string): Promise<Benchmark> {
  const body = await requestJson<{ benchmark: Omit<Benchmark, "runs"> }>(benchmarksPath(org), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reference }),
  });
  return { ...body.benchmark, runs: 0 };
}

export async function removeBenchmark(org: string, name: string): Promise<void> {
  await requestJson<{ ok: true }>(`${benchmarksPath(org)}/${name}`, { method: "DELETE" });
}

/** A task the benchmark had when added: its registry digest (`runId`) and package name. */
export interface BenchmarkTask {
  runId: string;
  taskId: string;
  /** `org/name@sha256:…` */
  registry?: string;
}

export async function fetchBenchmarkTasks(org: string, name: string): Promise<BenchmarkTask[]> {
  return (await requestJson<{ tasks: BenchmarkTask[] }>(`${benchmarksPath(org)}/${name}/tasks`))
    .tasks;
}

export function benchmarkVideoUrl(org: string, name: string, task: string, video: string): string {
  return `${benchmarksPath(org)}/${name}/task-files?${new URLSearchParams({ task, video })}`;
}

/** One task's files, as frozen when the benchmark was added. */
export function benchmarkTaskFiles(org: string, name: string, taskId: string): Promise<TaskFiles> {
  return requestJson<TaskFiles>(
    `${benchmarksPath(org)}/${name}/task-files?task=${encodeURIComponent(taskId)}`,
  );
}

export async function importBenchmark(
  org: string,
  file: File,
  progress: (percent: number) => void,
): Promise<Benchmark> {
  if (!file.size || file.size > MAX_IMPORT_BYTES)
    throw new Error("Choose a nonempty dataset up to 2 GiB");
  const id = crypto.randomUUID();
  for (let start = 0; start < file.size; start += IMPORT_CHUNK_BYTES) {
    const end = Math.min(file.size, start + IMPORT_CHUNK_BYTES);
    const { benchmark } = await requestJson<{ benchmark?: Omit<Benchmark, "runs"> }>(
      `${benchmarksPath(org)}/import`,
      {
        method: "POST",
        headers: {
          "content-type": "application/gzip",
          "x-upload-id": id,
          "content-range": `bytes ${start}-${end - 1}/${file.size}`,
        },
        body: file.slice(start, end),
      },
    );
    if (benchmark) return { ...benchmark, runs: 0 };
    progress(Math.floor((100 * end) / file.size));
  }
  throw new Error("Upload incomplete");
}

export async function canReleaseBenchmark(org: string, name: string) {
  const { benchmark } = await requestJson<{ benchmark: Pick<Benchmark, "ref"> }>(
    `${benchmarksPath(org)}/${name}`,
  );
  return benchmark.ref !== PRIVATE_IMPORT_REF;
}
