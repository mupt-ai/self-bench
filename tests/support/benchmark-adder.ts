import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationRoutesOptions } from "../../src/api/routes/evaluations.js";
import type { ArtifactStore } from "../../src/artifacts/index.js";
import type { BenchmarkStore } from "../../src/db/benchmarks.js";
import type { Vault } from "../../src/db/vault.js";
import { addBenchmarkWith, type BenchmarkAddInput } from "../../src/evaluation/benchmarks/add.js";
import { createBenchmarkAddActivities } from "../../src/evaluation/benchmarks/add-activities.js";

/** The fixture's route options, and a stand-in HTTP fetch for Harbor's public registry. */
export type FixtureRoutes = Partial<EvaluationRoutesOptions> & {
  registryFetch?: typeof fetch;
  sessionFixture?: (userId: number, req: IncomingMessage, res: ServerResponse) => Promise<Vault>;
};

/**
 * Runs the add workflow's steps in the request, with the worker's activities, so a test sees the
 * box settled when the add returns.
 */
export function inlineBenchmarkAdder(options: {
  artifacts: ArtifactStore;
  benchmarks: BenchmarkStore;
  env: NodeJS.ProcessEnv;
  registryFetch?: typeof fetch | undefined;
}) {
  const activities = createBenchmarkAddActivities({
    artifacts: options.artifacts,
    store: options.benchmarks,
    env: options.env,
    ...(options.registryFetch ? { fetch: options.registryFetch } : {}),
  });
  return (input: BenchmarkAddInput) => addBenchmarkWith(activities, input);
}
