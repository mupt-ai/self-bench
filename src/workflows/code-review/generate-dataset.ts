import {
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  executeChild,
  isCancellation,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import { boundedMap } from "../../generation/review/bounded.js";
import { checkDecision } from "../../generation/review/decision.js";
import { type DatasetSummary, summarizeOutcomes } from "../../generation/review/outcomes.js";
import { rankPulls } from "../../generation/review/ranking.js";
import type {
  CaseRef,
  DatasetDecision,
  DatasetKey,
  DiscoverySource,
  PullOutcome,
} from "../../generation/review/types.js";
import { record, task } from "../../temporal/activity-options.js";
import { selfBenchCodeReviewCaseWorkflow } from "./reconstruct-case.js";

/** A person's decision on one run's candidate cases. `run` names the run it answers. */
export const decideDataset =
  defineSignal<[{ run: string; decision: DatasetDecision }]>("decideDataset");
/** Ends a run without publishing anything. `run` names the run it answers. */
export const cancelDataset = defineSignal<[{ run: string }]>("cancelDataset");
/** Where the run is, and the candidate cases a person may decide on. Not kept in history. */
export const datasetPhase = defineQuery<DatasetPhase>("datasetPhase");

/** `scanning` until the candidates exist, `awaiting` for a decision, `closed` once it ends. */
export interface DatasetPhase {
  run: string;
  phase: "scanning" | "awaiting" | "closed";
  cases: CaseRef[];
}

/** How long a person has to decide before the run's candidates are dropped. */
export const DECISION_WINDOW = "7 days";

export type DatasetResult =
  | ({ run: string; status: "empty" | "cancelled" | "expired" } & DatasetSummary)
  | ({
      run: string;
      status: "published";
      published: number;
      declined: number;
      refused: number;
    } & DatasetSummary);

type Activities = ReturnType<typeof reviewDatasetActivities>;
const dataset = proxyActivities<Activities["workflows"]>(record({ attempts: 3 }));

interface RunState {
  phase: DatasetPhase["phase"];
  cases: CaseRef[];
  decision?: DatasetDecision;
  cancelled: boolean;
}

/**
 * Generates one repository's review dataset. The scope is frozen first; every enabled source is
 * discovered in parallel; PRs are deduplicated and ranked; each runs as a bounded child that
 * reconstructs its evidence and, when verifying, its causality and replay. Nothing is published
 * until a person sends `decideDataset` for this run, naming case IDs from `datasetPhase`. The first
 * decision or cancellation wins. Candidates, rubrics and plans live in the owner's records; this
 * history holds only IDs, counts and gate reasons.
 */
export async function selfBenchCodeReviewDatasetWorkflow(key: DatasetKey): Promise<DatasetResult> {
  const github = proxyActivities<Activities["workflows"]>(
    task({ timeout: "5 minutes", attempts: 2 }),
  );
  // An object, not a variable: a handler's assignment is invisible to flow analysis.
  const state: RunState = { phase: "scanning", cases: [], cancelled: false };
  setHandler(datasetPhase, () => ({ run: key.id, phase: state.phase, cases: state.cases }));
  setHandler(decideDataset, ({ run, decision }) => {
    // Early, stale or contradictory decisions are ignored: nobody can have seen the cases yet.
    if (run !== key.id || state.phase !== "awaiting" || state.decision || state.cancelled) return;
    if (checkDecision(state.cases, decision)) return;
    state.decision = decision;
  });
  setHandler(cancelDataset, ({ run }) => {
    if (run !== key.id || state.decision) return;
    state.cancelled = true;
  });
  const checked: number[] = [];
  try {
    const { settings } = await dataset.freezeScope(key);
    const found = await Promise.all(
      settings.sources.map(
        async (source) => [source, await github.discoverPulls(key, source)] as const,
      ),
    );
    const bySource: Partial<Record<DiscoverySource, number[]>> = {};
    for (const [source, numbers] of found) bySource[source] = numbers;
    checked.push(...rankPulls(bySource, settings.scanLimit));
    const outcomes = await boundedMap(checked, settings.concurrency, (pull) =>
      checkPull(key, pull, settings.verify),
    );
    const summary = summarizeOutcomes(outcomes);
    const kept = outcomes.flatMap((o) => (o.status === "candidate" ? [o.pull] : []));
    if (state.cancelled) return { run: key.id, status: "cancelled", ...summary };
    if (!kept.length) return { run: key.id, status: "empty", ...summary };
    state.cases = await dataset.listCases(key, kept);
    state.phase = "awaiting";
    await condition(() => state.decision !== undefined || state.cancelled, DECISION_WINDOW);
    const decision = state.decision;
    if (decision) {
      const { published, declined, refused } = await dataset.publishCases(key, kept, decision);
      return { run: key.id, status: "published", published, declined, refused, ...summary };
    }
    return { run: key.id, status: state.cancelled ? "cancelled" : "expired", ...summary };
  } finally {
    state.phase = "closed";
    // Runs on cancellation too: the candidates must not outlive the run.
    await CancellationScope.nonCancellable(() => dataset.clearDataset(key, checked));
  }
}

/** One PR's child. A child that fails for an infrastructure reason is `failed`, not `rejected`. */
async function checkPull(key: DatasetKey, pull: number, verify: boolean): Promise<PullOutcome> {
  try {
    return await executeChild(selfBenchCodeReviewCaseWorkflow, {
      workflowId: `${workflowInfo().workflowId}/pulls/${pull}`,
      args: [key, pull, verify],
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { pull, status: "failed" };
  }
}
