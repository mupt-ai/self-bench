import type { FailedTrial } from "../../evaluation/types.js";
import { askedEvaluationActivities, explainingEvaluationActivities } from "./proxies.js";

/**
 * Explains why a trial failed its tests (failure-summary.ts), after the trial has ended: started
 * by the trial itself, or by the app (failureExplainer), under the same workflow ID.
 */
export async function selfBenchFailedTrialWorkflow(trial: FailedTrial): Promise<void> {
  await (trial.explanation
    ? askedEvaluationActivities
    : explainingEvaluationActivities
  ).explainSolverTrial(trial);
}
