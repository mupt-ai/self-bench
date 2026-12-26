import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";
import { createArtifactStore } from "../artifacts/index.js";
import { buildCommit } from "../contracts/config/build-metadata.js";
import { loadWorkerConfig } from "../contracts/config/index.js";
import { workerProcessSettings, workerTarget } from "../contracts/config/worker.js";
import { openDatabase } from "../db/client.js";
import { withEvaluationStore } from "../db/evaluations.js";
import { createVault } from "../db/vault.js";
import { dariLinkApp, dariLinkGrants } from "../gateway/dari-link/link.js";
import { keepGatewaysFresh } from "../gateway/live-catalog.js";
import { closeSentry, initSentry } from "../lib/telemetry/sentry.js";
import { checkSandboxBackends } from "../sandbox/index.js";
import { removeEmptyModalCredentialOverrides } from "../sandbox/providers/modal/auth.js";
import { harborQueue } from "../workflows/shared/activity-options.js";
import { activityErrorInterceptor } from "./activity-errors.js";
import { activityEventInterceptor } from "./activity-events.js";
import { connectTemporalWorker } from "./connection.js";
import { idleTracker } from "./idle-exit.js";
import { supersededCheck } from "./superseded.js";
import type { WorkerContext } from "./worker-context.js";
import { resolveHarborConcurrency } from "./worker-memory.js";

// Local workers run both workloads. Split workers only load their own activity factory and bundle.
initSentry("worker");
removeEmptyModalCredentialOverrides();
const config = loadWorkerConfig();
const { role, shutdownGraceMs, idleExitMs } = workerProcessSettings(process.env);
const { workload, taskQueue } = workerTarget(process.env, config.temporal.taskQueue);
await checkSandboxBackends(config);
// Managed usage is billed at OpenRouter's live list prices; see gateway/live-catalog.ts.
await keepGatewaysFresh().ready;

const connection = await connectTemporalWorker(config.temporal);
// Batches need the database; stored credentials need it and the key, without which only
// local runs work.
const database = process.env.SELFBENCH_DATABASE_URL
  ? await openDatabase(process.env.SELFBENCH_DATABASE_URL, { light: role === "harbor" })
  : undefined;
const vault =
  database && process.env.SELFBENCH_EVAL_CREDENTIAL_KEY
    ? createVault(database.db, process.env.SELFBENCH_EVAL_CREDENTIAL_KEY)
    : undefined;
const rawArtifacts = createArtifactStore(config.artifact);
const dariLink = vault ? dariLinkGrants(vault.credentials, dariLinkApp(process.env)) : undefined;
const { secret, url } = config.sandboxCallback ?? {};
// A stopping worker (SIGTERM on a preemption, scale-in or rollout) stops polling at once through
// Temporal's handler, installed with the connection, and lets in-flight activities finish for
// shutdownGraceMs. Trials not yet solving leave for another worker instead: the pod is usually
// killed long before one could finish.
const stopping = new AbortController();
process.once("SIGTERM", () => stopping.abort());
const context: WorkerContext = {
  config,
  artifacts: database ? withEvaluationStore(rawArtifacts, database.db) : rawArtifacts,
  ...(database ? { db: database.db } : {}),
  ...(vault ? { vault } : {}),
  ...(dariLink ? { dariLink } : {}),
  ...(secret && url ? { sandboxApi: { secret, url } } : {}),
  stopping: stopping.signal,
};
const evaluation =
  workload === "generation"
    ? undefined
    : (await import("../evaluation/worker.js")).evaluationWorkerActivities(context);
const generation =
  workload === "evaluation"
    ? undefined
    : (await import("../generation/worker.js")).generationWorkerActivities(context);
const bundle =
  workload === "combined"
    ? "../workflows/index.js"
    : workload === "evaluation"
      ? "../workflows/evaluation/index.js"
      : "../workflows/generation.js";
const harborConcurrency = resolveHarborConcurrency(config.harborConcurrency);
const idle = idleTracker();
const workers = await Promise.all([
  ...(role === "harbor"
    ? []
    : [
        Worker.create({
          connection,
          namespace: config.temporal.namespace,
          taskQueue,
          workflowsPath: fileURLToPath(new URL(bundle, import.meta.url)),
          activities: { ...evaluation?.workflows, ...generation?.workflows },
          maxConcurrentActivityTaskExecutions: config.activityConcurrency,
          interceptors: {
            activity: [activityEventInterceptor(), activityErrorInterceptor(), idle.interceptor],
          },
          shutdownGraceTime: shutdownGraceMs,
        }),
      ]),
  ...(role === "workflows"
    ? []
    : [
        Worker.create({
          connection,
          namespace: config.temporal.namespace,
          taskQueue: harborQueue(taskQueue),
          activities: { ...evaluation?.harbor, ...generation?.harbor },
          maxConcurrentActivityTaskExecutions: harborConcurrency,
          interceptors: { activity: [activityErrorInterceptor(), idle.interceptor] },
          shutdownGraceTime: shutdownGraceMs,
        }),
      ]),
]);
const slots = [
  ...(role === "harbor" ? [] : [`activity concurrency ${config.activityConcurrency}`]),
  ...(role === "workflows" ? [] : [`Harbor concurrency ${harborConcurrency}`]),
];
console.log(
  `SelfBench ${workload} ${role} worker polling ${config.temporal.namespace}/${taskQueue} with ${slots.join(" and ")}`,
);
if (idleExitMs) {
  // A job-style worker stops polling once idle, once a newer release is deployed, or after a day
  // so it drains well inside Autopilot's seven-day protection of a running pod; running() returns
  // once it has drained.
  const startedAt = Date.now();
  const superseded =
    url && !/^0+$/.test(buildCommit) ? supersededCheck(buildCommit, url) : undefined;
  const check = setInterval(async () => {
    const replaced = await superseded?.();
    const retired = Date.now() - startedAt >= 24 * 60 * 60 * 1000;
    if (!replaced && !retired && idle.idleForMs() < idleExitMs) return;
    clearInterval(check);
    const why = replaced ? "replaced by a newer release" : "idle or retired";
    console.log(`SelfBench ${workload} ${role} worker stopping: ${why}, draining in-flight work`);
    for (const worker of workers) worker.shutdown();
  }, 30_000);
}
try {
  await Promise.all(workers.map((worker) => worker.run()));
} finally {
  try {
    await database?.close();
  } finally {
    await closeSentry();
  }
}
