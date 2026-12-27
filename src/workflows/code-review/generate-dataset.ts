import {
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import { checkDecision } from "../../generation/review/decision.js";
import { type DatasetSummary, summarizeOutcomes } from "../../generation/review/outcomes.js";
import type {
  CaseRef,
  DatasetDecision,
  DatasetKey,
  PullOutcome,
} from "../../generation/review/types.js";
import { record, task } from "../shared/activity-options.js";

export const decideDataset =
  defineSignal<[{ run: string; decision: DatasetDecision }]>("decideDataset");
export const cancelDataset = defineSignal<[{ run: string }]>("cancelDataset");
export const datasetPhase = defineQuery<DatasetPhase>("datasetPhase");

export interface DatasetPhase {
  run: string;
  phase: "discovery" | "mining" | "verification" | "awaiting" | "closed";
  cases: CaseRef[];
  kept: number[];
  total: number;
  completed: number;
}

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

/** The only generation workflow: follow-up discovery, causal review at the original point, and human approval. */
export async function selfBenchValidationBenchDatasetWorkflow(
  key: DatasetKey,
): Promise<DatasetResult> {
  const github = proxyActivities<Activities>(task({ timeout: "5 minutes", attempts: 2 }));
  const paid = proxyActivities<Activities>(task({ timeout: "35 minutes", attempts: 1 }));
  const records = proxyActivities<Activities>(record({ attempts: 3 }));
  const state: DatasetPhase = {
    run: key.id,
    phase: "discovery",
    cases: [],
    kept: [],
    total: 0,
    completed: 0,
  };
  let decision: DatasetDecision | undefined;
  let cancelled = false;
  setHandler(datasetPhase, () => state);
  setHandler(decideDataset, ({ run, decision: answer }) => {
    if (
      run === key.id &&
      state.phase === "awaiting" &&
      !decision &&
      !cancelled &&
      !checkDecision(state.cases, answer)
    )
      decision = answer;
  });
  setHandler(cancelDataset, ({ run }) => {
    if (run === key.id && state.phase === "awaiting" && !decision) cancelled = true;
  });
  const touched = new Set<number>();
  try {
    const leads = await github.discoverFollowups(key);
    Object.assign(state, { phase: "mining", total: leads.length, completed: 0 });
    const outcomes: PullOutcome[] = [];
    const originals = new Map<number, number[]>();
    for (const pull of leads) {
      touched.add(pull);
      try {
        const result = await github.mineFollowup(key, pull);
        if ("rejected" in result)
          outcomes.push({ pull, status: "rejected", reason: result.rejected });
        else originals.set(result.original, [...(originals.get(result.original) ?? []), pull]);
      } catch (error) {
        if (isCancellation(error)) throw error;
        outcomes.push({ pull, status: "failed" });
      }
      state.completed++;
    }
    Object.assign(state, { phase: "verification", total: originals.size, completed: 0 });
    let stopped = false;
    for (const [pull, fixes] of originals) {
      if (!stopped) {
        touched.add(pull);
        try {
          const result = await paid.generateValidationCase(key, pull, fixes);
          if ("ok" in result) outcomes.push({ pull, status: "candidate" });
          else if ("rejected" in result)
            outcomes.push({ pull, status: "rejected", reason: result.rejected });
          else stopped = true;
        } catch (error) {
          if (isCancellation(error)) throw error;
          // Do not start more paid work if cost/access/outcome of this call is unknown.
          stopped = true;
        }
      }
      if (stopped) outcomes.push({ pull, status: "failed" });
      state.completed++;
    }
    const summary = {
      ...summarizeOutcomes(outcomes),
      scanned: leads.length,
      ...(stopped && { stopped: true }),
    };
    state.kept = outcomes.flatMap((o) => (o.status === "candidate" ? [o.pull] : []));
    if (!state.kept.length) return { run: key.id, status: "empty", ...summary };
    state.cases = await records.listCases(key, state.kept);
    state.phase = "awaiting";
    await condition(() => decision !== undefined || cancelled, "7 days");
    state.phase = "closed";
    if (!decision) return { run: key.id, status: cancelled ? "cancelled" : "expired", ...summary };
    const result = await records.publishCases(key, state.kept, decision);
    return { run: key.id, status: "published", ...summary, ...result };
  } finally {
    state.phase = "closed";
    await CancellationScope.nonCancellable(() => records.clearDataset(key, [...touched]));
  }
}
