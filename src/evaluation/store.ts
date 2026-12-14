import { createHash } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import { evaluationArtifactPrefix, RepeatSpendError } from "../db/evaluation-rows.js";
import { dariRouter } from "../gateway/catalog.js";
import type { EvaluationInput, EvaluationRun } from "./types.js";

export { RepeatSpendError };

export const evaluationPrefix = evaluationArtifactPrefix;

export function requireEvaluations(
  store: ArtifactStore,
): NonNullable<ArtifactStore["evaluations"]> {
  if (!store.evaluations) throw new Error("Evaluation store requires Postgres");
  return store.evaluations;
}

export function initialEvaluation(input: EvaluationInput, modelLabel: string): EvaluationRun {
  const { tasks, ...metadata } = input;
  return {
    ...metadata,
    revision: 0,
    datasetKey: createHash("sha256")
      .update(
        JSON.stringify(
          tasks
            .map(({ runId, taskId, bundleKey }) => [runId, taskId, bundleKey])
            .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
        ),
      )
      .digest("hex"),
    modelLabel:
      input.credentials?.provider === "dari" ? dariRouter.label : (input.modelLabel ?? modelLabel),
    status: "queued",
    trials: tasks.flatMap((task) =>
      input.harnesses.map((harness) => ({
        taskId: task.taskId,
        runId: task.runId,
        harness,
        status: "queued",
        rewards: {},
        log: "",
        steps: [],
        artifacts: [],
      })),
    ),
  };
}

/** A run without its trials' logs, transcripts and artifact lists: what lists of runs show. */
export function runSummary(run: EvaluationRun): EvaluationRun {
  return {
    ...run,
    trials: run.trials.map(({ activity: _, ...trial }) => ({
      ...trial,
      log: "",
      steps: [],
      artifacts: [],
    })),
  };
}

/** Whether a run has not been deleted (deleteEvaluation). */
export const live = (run: Pick<EvaluationRun, "deletedAt">): boolean => !run.deletedAt;

export async function saveEvaluation(store: ArtifactStore, run: EvaluationRun): Promise<void> {
  return requireEvaluations(store).save(run);
}

/** Applies `change` to the latest evaluation record in a Postgres transaction. */
export async function updateEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  change: (run: EvaluationRun) => unknown,
): Promise<EvaluationRun> {
  return requireEvaluations(store).update(scope, id, change);
}

export async function getEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  options?: { includeOutput?: boolean },
): Promise<EvaluationRun | undefined> {
  return requireEvaluations(store).get(scope, id, options);
}

/** The scope's runs, newest first, leaving out deleted ones. */
export async function listEvaluations(
  store: ArtifactStore,
  scope: EvaluationScope,
): Promise<EvaluationRun[]> {
  return requireEvaluations(store).list(scope, { includeOutput: true });
}
