import type { ModelSummaryRequest } from "../../evaluation/summaries/model-summary.js";
import { summarizingEvaluationActivities } from "./proxies.js";

/**
 * Summarizes the configurations a person chose in one reply (model-summary.ts).
 *
 * @public
 */
export async function selfBenchModelSummaryWorkflow(request: ModelSummaryRequest): Promise<void> {
  await summarizingEvaluationActivities.summarizeSolverModels(request);
}
