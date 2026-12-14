import { createBenchmarkStore } from "../db/benchmarks.js";
import type { GatewayUsage } from "../gateway/platform.js";
import { createGatewayUsageStore } from "../gateway/usage-store.js";
import type { WorkerActivitiesByQueue, WorkerContext } from "../temporal/worker-context.js";
import { createEvaluationActivities } from "./activities.js";
import { createBenchmarkAddActivities } from "./benchmarks/add-activities.js";

/** Evaluation's activities, by queue. */
export function evaluationWorkerActivities(context: WorkerContext): WorkerActivitiesByQueue {
  const { artifacts, db, vault, dariLink, sandboxApi, stopping } = context;
  const gatewayUsage = db ? createGatewayUsageStore(db) : undefined;
  // API keys' trials call the API's model gateway, at the address sandboxes reach the API by (the
  // one their callbacks use), and read back what it recorded their calls cost.
  const { runSolverTrial, gradeSolverTrial, prepareTaskImages, ...evaluation } =
    createEvaluationActivities(
      artifacts,
      vault,
      sandboxApi,
      stopping,
      sandboxApi && gatewayUsage
        ? {
            api: sandboxApi,
            usage: gatewayUsage,
            recordUsage: (usage: GatewayUsage) => gatewayUsage.record(usage),
            ...(dariLink ? { dariLink } : {}),
          }
        : undefined,
    );
  // Adding a registry dataset: the freeze on the Harbor queue, the box's record on the other.
  const { freezeBenchmarkTasks, ...benchmarkRecords } = createBenchmarkAddActivities({
    artifacts,
    ...(db ? { store: createBenchmarkStore(db) } : {}),
  });
  return {
    workflows: { ...evaluation, ...benchmarkRecords },
    harbor: { runSolverTrial, gradeSolverTrial, prepareTaskImages, freezeBenchmarkTasks },
  };
}
