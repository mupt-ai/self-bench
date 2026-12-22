/** Explicit registry of every coding dataset generation and task maintenance workflow. */

export { selfBenchAuthorWorkflow } from "./author-task.js";
export {
  selfBenchTaskImagesBackfillWorkflow,
  selfBenchTaskImagesWorkflow,
} from "./build-task-images.js";
export {
  selfBenchTaskConversionBackfillWorkflow,
  selfBenchTaskConversionWorkflow,
} from "./convert-task.js";
export { selfBenchBatchWorkflow } from "./generate-dataset.js";
export { selfBenchDiscoveryShardWorkflow } from "./source-pr-candidates.js";
export { selfBenchDocsSuggestionsWorkflow } from "./suggest-docs-tasks.js";
