import {
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import { checkDecision } from "../../generation/review/decision.js";
import type { DatasetSummary } from "../../generation/review/outcomes.js";
import type { DatasetDecision, DatasetKey } from "../../generation/review/types.js";
import { record, task } from "../shared/activity-options.js";
import { type DatasetPhase, findCases } from "./find-cases.js";

export const decideDataset =
  defineSignal<[{ run: string; decision: DatasetDecision }]>("decideDataset");
export const cancelDataset = defineSignal<[{ run: string }]>("cancelDataset");
export const datasetPhase = defineQuery<DatasetPhase>("datasetPhase");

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

/** The only generation workflow: find later fixes, trace and verify the PRs they correct, then wait for a person. */
export async function selfBenchValidationBenchDatasetWorkflow(
  key: DatasetKey,
): Promise<DatasetResult> {
  const github = proxyActivities<Activities>(task({ timeout: "5 minutes", attempts: 2 }));
  const models = proxyActivities<Activities>(task({ timeout: "35 minutes", attempts: 1 }));
  const records = proxyActivities<Activities>(record({ attempts: 3 }));
  const state: DatasetPhase = {
    run: key.id,
    phase: "discovery",
    cases: [],
    kept: [],
    total: 0,
    completed: 0,
    found: 0,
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
  try {
    const { discoverFixes } = github;
    const { traceFix, generateValidationCase } = models;
    const summary = await findCases(
      key,
      { discoverFixes, traceFix, generateValidationCase },
      state,
    );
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
    await CancellationScope.nonCancellable(() => records.clearDataset(key));
  }
}
