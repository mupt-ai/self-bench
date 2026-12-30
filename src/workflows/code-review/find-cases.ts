import { isCancellation } from "@temporalio/workflow";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import { type DatasetSummary, summarizeOutcomes } from "../../generation/review/outcomes.js";
import type {
  CaseRef,
  DatasetKey,
  PullOutcome,
  StepResult,
} from "../../generation/review/types.js";

export interface DatasetPhase {
  run: string;
  phase: "discovery" | "mining" | "verification" | "awaiting" | "closed";
  cases: CaseRef[];
  kept: number[];
  total: number;
  completed: number;
  found: number;
}

type Steps = Pick<
  ReturnType<typeof reviewDatasetActivities>,
  "discoverFixes" | "traceFix" | "generateValidationCase"
>;

/**
 * Traces later fixes until enough original PRs are found, then verifies each one. Steps run one at
 * a time, and none starts once spending has stopped. `state` shows progress and keeps the cases.
 */
export async function findCases(
  key: DatasetKey,
  steps: Steps,
  state: DatasetPhase,
): Promise<DatasetSummary> {
  const outcomes: PullOutcome[] = [];
  let stopped = false;

  /** One PR's step: its result, or undefined once the reason it went no further is noted. */
  async function check<T>(pull: number, step: () => Promise<StepResult<T>>) {
    const result = stopped ? { status: "stopped" as const } : await settled(step());
    state.completed++;
    if (result.status === "ok") return result;
    if (result.status === "stopped") stopped = true;
    outcomes.push(
      result.status === "rejected" ? { pull, ...result } : { pull, status: "failed" as const },
    );
    return undefined;
  }

  const { fixes, limit } = await steps.discoverFixes(key);
  Object.assign(state, { phase: "mining", total: fixes.length });
  const originals = new Map<number, number[]>();
  for (const fix of fixes) {
    if (stopped || originals.size === limit) break;
    const traced = await check(fix, () => steps.traceFix(key, fix));
    if (!traced) continue;
    originals.set(traced.original, [...(originals.get(traced.original) ?? []), fix]);
    state.found = originals.size;
  }
  const scanned = state.completed;

  Object.assign(state, { phase: "verification", total: originals.size, completed: 0 });
  for (const [pull, sources] of originals) {
    const verified = await check(pull, () => steps.generateValidationCase(key, pull, sources));
    if (!verified) continue;
    outcomes.push({ pull, status: "candidate" });
    state.kept.push(pull);
  }
  return summarizeOutcomes(outcomes, scanned, stopped);
}

/** A step whose answer never arrived has an unknown cost, so it ends spending like a refusal. */
async function settled<T>(step: Promise<StepResult<T>>): Promise<StepResult<T>> {
  try {
    return await step;
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { status: "stopped" };
  }
}
