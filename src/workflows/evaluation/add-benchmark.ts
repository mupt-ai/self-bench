import { proxyActivities } from "@temporalio/workflow";
import {
  addBenchmarkWith,
  type BenchmarkAddActivities,
  type BenchmarkAddInput,
} from "../../evaluation/benchmarks/add.js";
import { harbor, record } from "../shared/activity-options.js";

/**
 * Adds a Harbor registry dataset as a benchmark (benchmark-add.ts). The freeze runs on a Harbor
 * worker: downloading a large dataset takes minutes, and a refused task fails it at once.
 *
 * @public
 */
export async function selfBenchBenchmarkAddWorkflow(input: BenchmarkAddInput): Promise<void> {
  const freezing = proxyActivities<BenchmarkAddActivities>(
    harbor({
      timeout: "30 minutes",
      attempts: 2,
      final: ["UnsafeHarborTaskError"],
      heartbeat: "2 minutes",
    }),
  );
  const settling = proxyActivities<BenchmarkAddActivities>(record());
  await addBenchmarkWith(
    {
      freezeBenchmarkTasks: freezing.freezeBenchmarkTasks,
      finishBenchmark: settling.finishBenchmark,
      failBenchmark: settling.failBenchmark,
    },
    input,
  );
}
