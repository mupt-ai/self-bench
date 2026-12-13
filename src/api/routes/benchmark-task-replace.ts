import type { IncomingMessage } from "node:http";
import { PRIVATE_IMPORT_REF } from "../../contracts/harbor-registry.js";
import type { Benchmark, BenchmarkStore } from "../../db/benchmarks.js";
import type { User } from "../../db/users.js";
import { replaceTask } from "../../evaluation/benchmarks/replace-task.js";
import { HttpError } from "../../lib/http-error.js";
import { receiveBenchmark } from "./benchmark-upload.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { type Reply, unfinishedRuns } from "./org-scope.js";

/** `/tasks/<taskId>` after a benchmark's path; the id's slash may be sent as is or as `%2F`. */
export const TASK_PATH = /^\/tasks\/(.+)$/;

/**
 * `PUT …/benchmarks/<org>/<name>/tasks/<taskId>`: one task of a ready private import replaced
 * by an uploaded .tar.gz, received in the import's chunks (202 until the last one).
 */
export async function replaceTaskRoute(
  options: EvaluationRoutesOptions,
  store: BenchmarkStore,
  request: IncomingMessage,
  benchmark: Benchmark,
  encoded: string,
  tenant: { id: number },
  user: User,
): Promise<Reply> {
  if (request.method !== "PUT") return [405, { error: "Method not allowed" }];
  let taskId: string;
  try {
    taskId = decodeURIComponent(encoded);
  } catch {
    return [404, { error: "Task not found" }];
  }
  // The stored row says where the benchmark came from; a registry dataset stays as published.
  if (benchmark.ref !== PRIVATE_IMPORT_REF)
    return [409, { error: "Public Harbor registry benchmarks are read-only" }];
  if (benchmark.status !== "ready") return [409, { error: "This benchmark isn't ready" }];
  if (!(await store.tasks(benchmark.id)).some((task) => task.taskId === taskId))
    return [404, { error: "Task not found" }];
  if (request.headers["content-type"] !== "application/gzip")
    return [415, { error: "Choose a .tar.gz task" }];
  const busy = await unfinishedRuns(options, { benchmarkId: benchmark.id }, "benchmark");
  if (busy)
    return [409, { error: "Cancel this benchmark's unfinished runs before replacing a task" }];
  try {
    const upload = await receiveBenchmark(request, tenant.id, user.id, options.artifacts);
    if (!upload) return [202, { pending: true }];
    const task = await replaceTask(
      upload,
      store,
      options.artifacts,
      benchmark,
      taskId,
      options.env ?? process.env,
    );
    return [200, { task, digest: task.registry.slice(task.registry.indexOf("@") + 1) }];
  } catch (error) {
    if (error instanceof HttpError) return [error.status, { error: error.message }];
    throw error;
  }
}
