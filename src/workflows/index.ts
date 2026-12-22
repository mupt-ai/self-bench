/**
 * Explicit registry of every Temporal workflow SelfBench runs.
 *
 * Combined workers (`SELFBENCH_WORKER_WORKLOAD=combined`) bundle this file directly. Split workers
 * bundle `./evaluation/index.ts` or `./generation.ts`. Keep every exported name stable: Temporal
 * matches running and replaying executions by workflow function name.
 */

// Code review
export { selfBenchCodeReviewDatasetWorkflow } from "./code-review/generate-dataset.js";
export { selfBenchCodeReviewCaseWorkflow } from "./code-review/reconstruct-case.js";
export { selfBenchReviewRegressionWorkflow } from "./code-review/replay-regression.js";
// Coding dataset generation & task maintenance
export { selfBenchAuthorWorkflow } from "./coding/author-task.js";
export {
  selfBenchTaskImagesBackfillWorkflow,
  selfBenchTaskImagesWorkflow,
} from "./coding/build-task-images.js";
export {
  selfBenchTaskConversionBackfillWorkflow,
  selfBenchTaskConversionWorkflow,
} from "./coding/convert-task.js";
export { selfBenchBatchWorkflow } from "./coding/generate-dataset.js";
export { selfBenchDiscoveryShardWorkflow } from "./coding/source-pr-candidates.js";
export { selfBenchDocsSuggestionsWorkflow } from "./coding/suggest-docs-tasks.js";

// Evaluation
export { selfBenchBenchmarkAddWorkflow } from "./evaluation/add-benchmark.js";
export { selfBenchTaskAuditWorkflow } from "./evaluation/audit-task.js";
export { selfBenchFailedTrialWorkflow } from "./evaluation/explain-failed-trial.js";
export { selfBenchRegradeWorkflow } from "./evaluation/regrade-trial.js";
export { selfBenchEvaluationRunWorkflow } from "./evaluation/run-evaluation.js";
export { selfBenchSolverTrialWorkflow } from "./evaluation/run-trial.js";
export { selfBenchModelSummaryWorkflow } from "./evaluation/summarize-model.js";
