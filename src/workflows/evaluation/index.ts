/**
 * Explicit registry of every evaluation workflow.
 *
 * Split evaluation workers (`SELFBENCH_WORKER_WORKLOAD=evaluation`) bundle this file directly.
 */

export { selfBenchBenchmarkAddWorkflow } from "./add-benchmark.js";
export { selfBenchTaskAuditWorkflow } from "./audit-task.js";
export { selfBenchFailedTrialWorkflow } from "./explain-failed-trial.js";
export { selfBenchRegradeWorkflow } from "./regrade-trial.js";
export { selfBenchEvaluationRunWorkflow } from "./run-evaluation.js";
export { selfBenchSolverTrialWorkflow } from "./run-trial.js";
export { selfBenchModelSummaryWorkflow } from "./summarize-model.js";
