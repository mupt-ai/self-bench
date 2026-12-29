import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../artifacts/index.js";
import { prepareNativeImages } from "../harbor/runner/prepare-images.js";
import { startFromTaskImages } from "../harbor/tasks/registry-pull.js";
import {
  assertHostSafePublishedTask,
  assertHostSafeTask,
  readTaskConfig,
} from "../harbor/tasks/task-safety.js";
import { assertComposeRuns, UnsupportedHarborTaskError } from "../harbor/tasks/unsupported.js";
import { checkResources, requestedResources } from "../sandbox/resources.js";
import { credentialExecution } from "./execution.js";
import { unpackTrialTask } from "./task-bundle.js";
import { preparesTaskImages } from "./trials/input.js";
import { taskImagesFailed } from "./trials/refusal.js";
import type { RunnerOptions } from "./trials/runner.js";
import type { EvaluationInput } from "./types.js";

const PREPARE_TIMEOUT_MS = 60 * 60 * 1000;

/** A task we can't run fails its trials with why, before any spends. */
function refusedImages(error: unknown): never {
  throw error instanceof UnsupportedHarborTaskError ? taskImagesFailed(error.message) : error;
}

/**
 * Pre-builds the images of the one task in `input` natively with the evaluation's own sandbox
 * credentials (Modal image cache or E2B template), so parallel trials never build side by side.
 * Returns what it did, one line per image (`<role> <built|exists|skipped> [id]`).
 */
export async function prepareTaskImages(
  store: ArtifactStore,
  input: EvaluationInput,
  options: RunnerOptions = {},
): Promise<string> {
  const [task] = input.tasks;
  if (!task || input.tasks.length !== 1) throw new Error("Prepare one task at a time");
  if (!preparesTaskImages(input.sandbox)) return "";
  if (!options.vault) throw new Error("Credential storage unavailable on the worker");
  const root = await mkdtemp(join(tmpdir(), "selfbench-prepare-"));
  try {
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const execution = await credentialExecution(
      input,
      home,
      options.env ?? process.env,
      options.vault,
    );
    const child = execution.child;
    const taskPath = await unpackTrialTask(store, input, task, root, {
      ...(options.snapshotLink ? { snapshotLink: options.snapshotLink } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (task.registry) await assertHostSafePublishedTask(taskPath, child).catch(refusedImages);
    else await assertHostSafeTask(taskPath, child);
    await assertComposeRuns(taskPath, input.sandbox).catch(refusedImages);
    const fit = checkResources(
      requestedResources(await readTaskConfig(taskPath)),
      execution.sandboxLimits,
      input.sandbox,
    );
    if (fit.errors.length) {
      throw taskImagesFailed(
        `This task ${fit.errors.join(", ")} (the sandbox credential's limits)`,
      );
    }
    const pull = await startFromTaskImages(taskPath, task.images, input.sandbox, {
      env: options.env ?? process.env,
      ...(options.snapshotLink ? { callback: options.snapshotLink } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
      : AbortSignal.timeout(PREPARE_TIMEOUT_MS);
    const outcome = (
      await prepareNativeImages({
        taskPath,
        environment: input.sandbox,
        env: { ...child, ...pull },
        signal,
        ...(options.taskEnvFactory ? { taskEnvFactory: options.taskEnvFactory } : {}),
      })
    ).trim();
    const failed = outcome
      .split("\n")
      .flatMap((line) => /^(agent|verifier) failed (.*)$/.exec(line)?.slice(1) ?? []);
    if (failed.length) throw taskImagesFailed(`The ${failed[0]} image: ${failed[1]}`);
    return outcome;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
