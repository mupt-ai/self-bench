import { Context } from "@temporalio/activity";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { BenchmarkStore } from "../../db/benchmarks.js";
import { freezeRegistryTasks } from "../frozen-tasks.js";
import type { BenchmarkAddActivities } from "./add.js";

/** How often a freeze tells Temporal it is alive while registry tasks download. */
const HEARTBEAT_MS = 30_000;

/** Keeps a long activity's heartbeat going; outside an activity (tests), does nothing. */
async function heartbeating<T>(work: () => Promise<T>): Promise<T> {
  let context: Context | undefined;
  try {
    context = Context.current();
  } catch {
    return work();
  }
  const timer = setInterval(() => context?.heartbeat(), HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/**
 * The freeze runs on the Harbor queue, beside trials: it downloads public tasks directly over
 * HTTPS and checks them against the worker's own environment. The benchmark's record is written
 * from the workflow queue, which holds the database.
 */
export function createBenchmarkAddActivities(options: {
  artifacts: ArtifactStore;
  store?: BenchmarkStore;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): BenchmarkAddActivities {
  const { artifacts, store, env = process.env, fetch: fetchFn } = options;
  const records = () => {
    if (!store) throw new Error("Benchmarks need the database");
    return store;
  };
  return {
    freezeBenchmarkTasks: ({ name, ref }) =>
      heartbeating(() => freezeRegistryTasks(artifacts, [`${name}@${ref}`], env, fetchFn)),
    finishBenchmark: (id, tasks) => records().finish(id, tasks),
    failBenchmark: (id, error) => records().fail(id, error),
  };
}
