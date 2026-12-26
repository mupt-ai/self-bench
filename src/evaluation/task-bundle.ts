import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "smol-toml";
import type { ArtifactStore } from "../artifacts/index.js";
import { attemptSnapshot } from "../artifacts/snapshot-store.js";
import { AGENT_MINUTES } from "../contracts/agent-limit.js";
import type { ArtifactRef } from "../contracts/index.js";
import type { TaskLimitEdits } from "../contracts/task-limits.js";
import { withLimits } from "../harnesses/harbor/task-limits.js";
import { readTaskConfig, refuseWithoutRetry } from "../harnesses/harbor/task-safety.js";
import { extractRegularArchive } from "../lib/archive.js";
import { GATE_TASK_FILE, restoreSnapshot } from "../sandbox/gate-bundle.js";
import { unpackTask } from "../sandbox/remote-gate.js";
import { refuseTrial } from "./trials/refusal.js";
import type { EvaluationInput } from "./types.js";

// PostHog task bundles include compressed repository snapshots larger than 350 MiB.
// Keep a bounded compressed size; extractRegularArchive separately caps unpacked data.
export const MAX_EVALUATION_BUNDLE_BYTES = 512 * 1024 * 1024;

export function assertEvaluationBundleSize(size: number): void {
  if (size > MAX_EVALUATION_BUNDLE_BYTES) throw refuseTrial("Task bundle exceeds 512 MiB");
}

const COMPILED_BUNDLE = "/harbor-task.tar.gz";

/**
 * The limits `task` runs with in `input`, over its bundle's own. A run from before tasks had their
 * own took its repository's agent minutes and test sites, which it goes on using.
 */
export function frozenLimits(
  input: Pick<EvaluationInput, "agentMinutes" | "gradingHosts">,
  task: EvaluationInput["tasks"][number],
): TaskLimitEdits {
  const { agentMinutes = AGENT_MINUTES, gradingHosts = [] } = input;
  return (
    task.limits ?? {
      ...(agentMinutes === AGENT_MINUTES ? {} : { agentMinutes }),
      ...(gradingHosts.length > 0 ? { addedTestHosts: gradingHosts } : {}),
    }
  );
}

/**
 * Unpacks the Harbor task one trial runs under `trialRoot` and returns its directory. The
 * task.toml of a task SelfBench built has its limits written out; a registry task's is untouched.
 * Every sandbox provider gets the same files.
 */
export async function unpackTrialTask(
  store: ArtifactStore,
  input: Pick<EvaluationInput, "agentMinutes" | "gradingHosts">,
  task: EvaluationInput["tasks"][number],
  trialRoot: string,
  options: { signal?: AbortSignal },
): Promise<string> {
  const directory = await unpack(store, task.bundleKey, trialRoot, options.signal);
  if (!task.registry) {
    const config = await readTaskConfig(directory).catch(refuseWithoutRetry);
    const limited = withLimits(config, frozenLimits(input, task));
    await writeFile(join(directory, "task.toml"), stringify(limited));
  }
  return directory;
}

/**
 * A bundle whose compile also wrote the gate task is rebuilt from it and the snapshot, which is
 * streamed to disk and stored once, so the repository's size does not limit the task. Any other
 * bundle is unpacked whole.
 */
async function unpack(
  store: ArtifactStore,
  bundleKey: string,
  trialRoot: string,
  signal = new AbortController().signal,
): Promise<string> {
  // Any trouble finding the split files only means reading the full bundle.
  const split = await splitBundle(store, bundleKey).catch(() => undefined);
  const extracted = join(trialRoot, "task");
  if (split) {
    await mkdir(extracted);
    const directory = await unpackTask(store, split.gate, extracted, signal);
    await restoreSnapshot(store, split.snapshot, directory, signal);
    return directory;
  }
  const bundle = await store.getByKey(bundleKey);
  if (!bundle) throw refuseTrial("Task bundle is missing");
  assertEvaluationBundleSize(bundle.byteLength);
  const archive = join(trialRoot, "task.tar.gz");
  await writeFile(archive, bundle, { mode: 0o600 });
  await mkdir(extracted);
  await extractRegularArchive(archive, extracted, { signal });
  return await readFile(join(extracted, "harbor-task", "task.toml")).then(
    () => join(extracted, "harbor-task"),
    () => extracted,
  );
}

/** The gate task and snapshot a compile wrote beside its bundle; undefined for older compiles. */
async function splitBundle(
  store: ArtifactStore,
  bundleKey: string,
): Promise<{ gate: ArtifactRef; snapshot: ArtifactRef } | undefined> {
  if (!bundleKey.endsWith(COMPILED_BUNDLE)) return undefined;
  const directory = bundleKey.slice(0, -COMPILED_BUNDLE.length);
  const [gate, pointer] = await Promise.all([
    store.stat(`${directory}/${GATE_TASK_FILE}`),
    attemptSnapshot(store, directory),
  ]);
  const snapshot = pointer && (await store.stat(pointer.key));
  if (!gate || !snapshot) return undefined;
  assertEvaluationBundleSize(gate.sizeBytes);
  const contentType = "application/gzip";
  return {
    gate: { ...gate, contentType },
    snapshot: { ...snapshot, sha256: pointer.sha256, contentType },
  };
}
