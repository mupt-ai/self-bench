import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import { executionEnvironment } from "../../contracts/config/execution-environment.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import type { TaskImages } from "../../contracts/index.js";
import {
  type HarborJobResult,
  harborInfrastructureError,
  readHarborJobResult,
} from "../../harbor/runner/results.js";
import { runNativeTrial } from "../../harbor/runner/trial-runner.js";
import { authoredImageBuildFailure } from "../../harbor/sandboxes/image-build.js";
import type { TaskEnvFactory } from "../../harbor/sandboxes/types.js";
import { startFromTaskImages } from "../../harbor/tasks/registry-pull.js";
import { prepareHarborRun, refuseWithoutRetry } from "../../harbor/tasks/task-safety.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import { providerEnvironment } from "../../sandbox/provider-environment.js";
import { type HarborLiveRun, harborLiveFeed, providerSecrets } from "./harbor-live.js";
import { activityAttempt } from "./helpers.js";
import { smokeResult } from "./smoke-result.js";
import { agentStarted, trialError } from "./trial-result.js";

const GATE_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/** Runs one native smoke (`nop`) or `oracle` verification gate over a task directory. */
export async function harborRun(
  taskDirectory: string,
  root: string,
  taskId: string,
  run: HarborLiveRun,
  environment: SelfBenchConfig["harborEnvironment"],
  signal: AbortSignal,
  live?: { store: ArtifactStore; prefix: string; run: HarborLiveRun },
  pulling?: {
    readonly images: TaskImages;
    readonly serving: Parameters<typeof startFromTaskImages>[3];
  },
  extraEnv?: Readonly<Record<string, string>>,
  taskEnvFactory?: TaskEnvFactory,
): Promise<HarborJobResult> {
  const jobsDirectory = join(root, "jobs");
  const agent = run === "nop" ? "smoke" : "oracle";
  const jobName = `${taskId}-${run}-${crypto.randomUUID().slice(0, 8)}`;
  const env = providerEnvironment(executionEnvironment(), environment);
  const harbor = await prepareHarborRun(taskDirectory, root, env, {
    sandbox: environment,
    signal,
  }).catch(refuseWithoutRetry);
  const pull = pulling
    ? await startFromTaskImages(taskDirectory, pulling.images, environment, pulling.serving)
    : {};
  const runEnv = { ...harbor.env, ...pull, ...extraEnv };
  const feed =
    live &&
    harborLiveFeed(live.store, live.prefix, live.run, join(jobsDirectory, jobName), {
      attempt: activityAttempt(),
      secrets: providerSecrets(runEnv),
    });
  const gateSignal = AbortSignal.any([harbor.guard.signal, AbortSignal.timeout(GATE_TIMEOUT_MS)]);
  await harbor.guard
    .watch(
      runNativeTrial({
        timeoutMs: GATE_TIMEOUT_MS,
        taskPath: taskDirectory,
        jobsPath: jobsDirectory,
        jobName,
        agent,
        environment,
        env: runEnv,
        signal: gateSignal,
        ...(taskEnvFactory ? { taskEnvFactory } : {}),
        ...(feed
          ? { onOutput: (stream, chunk) => feed.push(stream, Buffer.from(chunk, "utf8")) }
          : {}),
      }),
    )
    .catch((error: unknown) => {
      if (error instanceof SandboxCapacityError)
        throw ApplicationFailure.nonRetryable(error.message, SandboxCapacityError.type);
      refuseWithoutRetry(error);
    })
    .finally(() => feed?.close());

  const result = await readHarborJobResult(jobsDirectory, jobName).catch(refuseWithoutRetry);
  const infrastructure = harborInfrastructureError(result.trial);
  if (infrastructure) {
    const buildLog = authoredImageBuildFailure(infrastructure);
    if (buildLog) {
      return { ...result, trialLog: [result.trialLog, buildLog].filter(Boolean).join("\n\n") };
    }
    throw new Error(`Gate ${run} infrastructure failure for ${taskId}: ${infrastructure}`);
  }
  const error = trialError(result.trial);
  if (!error || smokeResult(result.trial).failed || agentStarted(result.trial) || pulling) {
    return result;
  }
  const buildLog = authoredImageBuildFailure(error);
  if (buildLog) {
    return { ...result, trialLog: [result.trialLog, buildLog].filter(Boolean).join("\n\n") };
  }
  throw new Error(`Gate ${run} infrastructure failure for ${taskId}: ${error}`);
}
