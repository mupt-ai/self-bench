import type { ArtifactStore } from "../artifacts/index.js";
import { sha256 } from "../lib/hash.js";
import {
  endpointHostsOf,
  gradedTrial,
  type ReleasedResult,
  type TrialLine,
  type TrialSource,
} from "./release-trials.js";

/** How many runs are read, and how many of a run's gradings written, at once. */
const RUNS = 4;
const WRITES = 16;

async function inBatches<T>(items: readonly T[], size: number, each: (item: T) => Promise<void>) {
  for (let start = 0; start < items.length; start += size)
    await Promise.all(items.slice(start, start + size).map(each));
}

/**
 * Stores each published trial's grading as its run holds it now, and names it on its result
 * (`ReleasedResult.graded`), so a later re-grade changes nothing public. A result that already
 * names one keeps it.
 */
export async function freezeGrading(
  artifacts: Pick<ArtifactStore, "put">,
  trials: TrialSource,
  line: TrialLine,
  detail: Record<string, unknown>,
): Promise<void> {
  const results = detail.results as Record<string, Record<string, ReleasedResult>>;
  const hosts = endpointHostsOf(detail.settingsDetail);
  const byRun = new Map<string, ReleasedResult[]>();
  for (const [setting, byTask] of Object.entries(results)) {
    // Copied, since a kept result is the public release's own.
    const copies = Object.entries(byTask).map(([task, result]) => [task, { ...result }] as const);
    results[setting] = Object.fromEntries(copies);
    for (const [, result] of copies) {
      const { evaluationId, graded } = result;
      if (evaluationId && !graded)
        byRun.set(evaluationId, [...(byRun.get(evaluationId) ?? []), result]);
    }
  }
  // A run holds every trial's logs, so only a few are held at once.
  await inBatches([...byRun], RUNS, async ([evaluationId, counted]) => {
    const run = await trials.run(line, evaluationId);
    await inBatches(counted, WRITES, async (result) => {
      const trial = run?.trials[result.trialIndex ?? -1];
      if (!trial) return;
      const bytes = Buffer.from(JSON.stringify(gradedTrial(trial, result, hosts)));
      const key = `release-gradings/${evaluationId}/${result.trialIndex}-${sha256(bytes.toString())}.json`;
      await artifacts.put(key, bytes, "application/json");
      result.graded = key;
    });
  });
}
