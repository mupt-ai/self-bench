/**
 * Generation worker workflow bundle (`SELFBENCH_WORKER_WORKLOAD=generation`).
 *
 * Combines the coding and code-review domain registries without pulling evaluation workflows.
 */

export * from "./code-review/index.js";
export * from "./coding/index.js";
