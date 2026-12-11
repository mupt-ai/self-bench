import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import { executionEnvironment } from "../../contracts/config/execution-environment.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import type { TaskImages } from "../../contracts/index.js";
import {
  HARBOR_PROCESS_TIMEOUT_MS,
  harborProcessEnvironment,
  harborRunArguments,
  verifyHarborVersion,
} from "../../harnesses/harbor/command.js";
import { authoredImageBuildFailure } from "../../harnesses/harbor/image-build.js";
import { startFromTaskImages } from "../../harnesses/harbor/registry-pull.js";
import {
  type HarborJobResult,
  harborInfrastructureError,
  readHarborJobResult,
} from "../../harnesses/harbor/results.js";
import { prepareHarborRun, refuseWithoutRetry } from "../../harnesses/harbor/task-safety.js";
import { runCommand } from "../../lib/process.js";
import { tail } from "../../lib/util.js";
import { providerEnvironment } from "../../sandbox/provider-environment.js";
import { type HarborLiveRun, harborLiveFeed, providerSecrets } from "./harbor-live.js";
import { activityAttempt } from "./helpers.js";

/** Runs smoke.sh inside the agent phase; see runtime/harbor_smoke.py. */
const SMOKE_AGENT = "harbor_smoke:SmokeAgent";

/** One `harbor run` over a task directory; jobs land under `<root>/jobs`. */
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
): Promise<HarborJobResult> {
  const jobsDirectory = join(root, "jobs");
  const agent = run === "nop" ? SMOKE_AGENT : "oracle";
  const jobName = `${taskId}-${run}-${crypto.randomUUID().slice(0, 8)}`;
  const env = harborProcessEnvironment(providerEnvironment(executionEnvironment(), environment));
  await verifyHarborVersion(env, signal);
  const harbor = await prepareHarborRun(taskDirectory, root, env, signal).catch(refuseWithoutRetry);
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
  const trial = runCommand(
    "harbor",
    harborRunArguments({
      taskPath: taskDirectory,
      jobsPath: jobsDirectory,
      jobName,
      agent,
      environment,
      quiet: false,
    }),
    {
      allowFailure: true,
      env: runEnv,
      timeoutMs: HARBOR_PROCESS_TIMEOUT_MS.gate,
      signal: harbor.guard.signal,
      ...(feed ? { onOutput: feed.push } : {}),
    },
  );
  const exited = await harbor.guard
    .watch(trial)
    .catch(refuseWithoutRetry)
    .finally(() => feed?.close());
  if (exited.exitCode !== 0)
    throw new Error(
      `Harbor ${run} exited ${exited.exitCode} for ${taskId}:\n${tail(`${exited.stdout}\n${exited.stderr}`.trim())}`,
    );
  const result = await readHarborJobResult(jobsDirectory, jobName).catch(refuseWithoutRetry);
  const infrastructure = harborInfrastructureError(result.trial);
  if (!infrastructure) return result;
  const buildLog = await authoredImageBuildFailure(infrastructure, env, signal);
  if (buildLog)
    return { ...result, trialLog: [result.trialLog, buildLog].filter(Boolean).join("\n\n") };
  throw new Error(`Harbor ${run} infrastructure failure for ${taskId}: ${infrastructure}`);
}
