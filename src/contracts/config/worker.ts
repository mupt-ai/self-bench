import { z } from "zod";

/**
 * Which task queues a worker process polls: everything (local and single-container deployments),
 * only the workflow queue, or only the Harbor queue, so the two can scale apart.
 */
type WorkerRole = "all" | "workflows" | "harbor";

export interface WorkerProcessSettings {
  readonly role: WorkerRole;
  /** How long a stopping worker lets in-flight activities finish before cancelling them. */
  readonly shutdownGraceMs: number;
  /**
   * When set, the worker stops itself after running nothing for this long, and stops taking work
   * after a day of polling. Harbor pods on GKE run as jobs that end this way, never by scale-in.
   */
  readonly idleExitMs?: number;
}

const schema = z.object({
  SELFBENCH_WORKER_ROLE: z.enum(["all", "workflows", "harbor"]).default("all"),
  SELFBENCH_WORKER_SHUTDOWN_GRACE_SECONDS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(0).default(0),
  ),
  SELFBENCH_WORKER_IDLE_EXIT_SECONDS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).optional(),
  ),
});

export function workerProcessSettings(environment: NodeJS.ProcessEnv): WorkerProcessSettings {
  const value = schema.parse(environment);
  return {
    role: value.SELFBENCH_WORKER_ROLE,
    shutdownGraceMs: value.SELFBENCH_WORKER_SHUTDOWN_GRACE_SECONDS * 1000,
    ...(value.SELFBENCH_WORKER_IDLE_EXIT_SECONDS
      ? { idleExitMs: value.SELFBENCH_WORKER_IDLE_EXIT_SECONDS * 1000 }
      : {}),
  };
}

/** The workload selects the registered handlers; the role selects which queues to poll. */
export function workerTarget(env: NodeJS.ProcessEnv, fallback: string) {
  const workload = z
    .enum(["combined", "evaluation", "generation"])
    .default("combined")
    .parse(env.SELFBENCH_WORKER_WORKLOAD);
  if (workload === "combined") return { workload, taskQueue: fallback };
  const evaluation = env.SELFBENCH_EVAL_TASK_QUEUE ?? fallback;
  const generation = env.SELFBENCH_GENERATION_TASK_QUEUE ?? fallback;
  const queues = [evaluation, generation, `${evaluation}-harbor`, `${generation}-harbor`];
  if (!evaluation.trim() || !generation.trim() || new Set(queues).size !== queues.length) {
    throw new Error("Split workers need distinct evaluation, generation and Harbor queues");
  }
  return { workload, taskQueue: workload === "evaluation" ? evaluation : generation };
}
