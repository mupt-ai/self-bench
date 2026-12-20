/** Every workflow type generation registers on the worker (src/temporal/workflows.ts). */

export { selfBenchBatchWorkflow } from "./batches/workflow.js";
export * from "./pipeline/workflows.js";
export { selfBenchReviewRegressionWorkflow } from "./regressions/workflow.js";
export { selfBenchDocsSuggestionsWorkflow } from "./suggestions/workflow.js";
export {
  selfBenchTaskConversionBackfillWorkflow,
  selfBenchTaskConversionWorkflow,
  selfBenchTaskImagesBackfillWorkflow,
  selfBenchTaskImagesWorkflow,
} from "./tasks/task-images-workflow.js";
