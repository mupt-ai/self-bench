import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { bundleWorkflowCode, DefaultLogger } from "@temporalio/worker";
import * as evaluation from "../../src/workflows/evaluation/index.js";
import * as generation from "../../src/workflows/generation.js";
import * as all from "../../src/workflows/index.js";

const REPLAY_COMPATIBLE_WORKFLOWS = [
  "selfBenchAuthorWorkflow",
  "selfBenchBatchWorkflow",
  "selfBenchBenchmarkAddWorkflow",
  "selfBenchDiscoveryShardWorkflow",
  "selfBenchDocsSuggestionsWorkflow",
  "selfBenchEvaluationRunWorkflow",
  "selfBenchFailedTrialWorkflow",
  "selfBenchModelSummaryWorkflow",
  "selfBenchRegradeWorkflow",
  "selfBenchValidationBenchDatasetWorkflow",
  "selfBenchSolverTrialWorkflow",
  "selfBenchTaskAuditWorkflow",
  "selfBenchTaskConversionBackfillWorkflow",
  "selfBenchTaskConversionWorkflow",
  "selfBenchTaskImagesBackfillWorkflow",
  "selfBenchTaskImagesWorkflow",
];

test("combined workflow registry equals the disjoint union of split worker registries", () => {
  const allNames = Object.keys(all).sort();
  const generationNames = Object.keys(generation).sort();
  const evaluationNames = Object.keys(evaluation).sort();
  const overlap = generationNames.filter((name) => evaluationNames.includes(name));

  expect(overlap).toEqual([]);
  expect([...generationNames, ...evaluationNames].sort()).toEqual(allNames);
  for (const [name, fn] of Object.entries(all)) {
    expect(typeof fn, `${name} must be a workflow function`).toBe("function");
    expect(fn.name).toBe(name);
  }
  for (const name of REPLAY_COMPATIBLE_WORKFLOWS) {
    expect(allNames).toContain(name);
  }
});

test("every Temporal worker workflow entrypoint bundles cleanly for the workflow isolate", async () => {
  const logger = new DefaultLogger("ERROR");
  for (const entry of [
    "src/workflows/index.ts",
    "src/workflows/evaluation/index.ts",
    "src/workflows/generation.ts",
  ]) {
    const bundle = await bundleWorkflowCode({
      workflowsPath: resolve(import.meta.dir, "../..", entry),
      logger,
    });
    expect(bundle.code.length, entry).toBeGreaterThan(0);
  }
}, 20_000);
