import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import type { SandboxCallback } from "../sandbox/contracts.js";
import { GATE_TASK_FILE } from "../sandbox/gate-bundle.js";
import { fetchSnapshotInBuild, unpackTask } from "../sandbox/remote-gate.js";
import { snapshotLinkUrl } from "../sandbox/snapshot-link.js";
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
 */
export async function unpackTrialTask(
  store: ArtifactStore,
  input: Pick<EvaluationInput, "sandbox" | "agentMinutes" | "gradingHosts">,
  task: EvaluationInput["tasks"][number],
  trialRoot: string,
  options: { snapshotLink?: SandboxCallback; signal?: AbortSignal },
): Promise<string> {
  const directory = await unpack(store, task, input.sandbox, trialRoot, options);
  if (!task.registry) {
    const config = await readTaskConfig(directory).catch(refuseWithoutRetry);
    const limited = withLimits(config, frozenLimits(input, task));
    await writeFile(join(directory, "task.toml"), stringify(limited));
  }
  return directory;
}

/**
 * On Modal, a task without images whose compile also wrote the snapshot-free gate task is read
 * from that, and its image builds fetch the snapshot through a signed link, so the worker never
 * holds the two repository snapshots. A task with services builds its verifier through Compose
 * inside the sandbox, so it, and every other trial, unpacks the full bundle.
 */
async function unpack(
  store: ArtifactStore,
  task: EvaluationInput["tasks"][number],
  sandbox: EvaluationInput["sandbox"],
  trialRoot: string,
  options: { snapshotLink?: SandboxCallback; signal?: AbortSignal },
): Promise<string> {
  const bundleKey = task.bundleKey;
  const link = sandbox === "modal" ? options.snapshotLink : undefined;
  // Any trouble finding the split files only means reading the full bundle.
  const split = link ? await splitBundle(store, bundleKey).catch(() => undefined) : undefined;
  if (link && split) {
    const root = join(trialRoot, "task");
    await mkdir(root);
    const directory = await unpackTask(
      store,
      split.gate,
      root,
      options.signal ?? new AbortController().signal,
    );
    const composed = await access(join(directory, "tests", "docker-compose.yaml")).then(
      () => true,
      () => false,
    );
    if (!composed) {
      await fetchSnapshotInBuild(directory, {
        bundle: split.gate,
        snapshotUrl: snapshotLinkUrl(link.url, split.snapshot, link.secret),
        snapshotSha256: split.snapshot.sha256,
      });
      return directory;
    }
    await rm(root, { recursive: true, force: true });
  }
  const bundle = await store.getByKey(bundleKey);
  if (!bundle) throw refuseTrial("Task bundle is missing");
  assertEvaluationBundleSize(bundle.byteLength);
  const archive = join(trialRoot, "task.tar.gz");
  await writeFile(archive, bundle, { mode: 0o600 });
  const extracted = join(trialRoot, "task");
  await mkdir(extracted);
  await extractRegularArchive(archive, extracted, options.signal ? { signal: options.signal } : {});
  return await readFile(join(extracted, "harbor-task", "task.toml")).then(
    () => join(extracted, "harbor-task"),
    () => extracted,
  );
}

/** The gate task and snapshot a compile wrote beside its bundle; undefined for older compiles. */
async function splitBundle(
  store: ArtifactStore,
  bundleKey: string,
): Promise<{ gate: ArtifactRef; snapshot: { key: string; sha256: string } } | undefined> {
  if (!bundleKey.endsWith(COMPILED_BUNDLE)) return undefined;
  const directory = bundleKey.slice(0, -COMPILED_BUNDLE.length);
  const [gate, snapshot] = await Promise.all([
    store.stat(`${directory}/${GATE_TASK_FILE}`),
    attemptSnapshot(store, directory),
  ]);
  if (!gate || !snapshot) return undefined;
  assertEvaluationBundleSize(gate.sizeBytes);
  return {
    gate: { ...gate, contentType: "application/gzip" },
    snapshot: { key: snapshot.key, sha256: snapshot.sha256 },
  };
}
