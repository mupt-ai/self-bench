import type { ArtifactStore } from "../artifacts/index.js";
import { initialEvaluation, requireEvaluations } from "./store.js";
import type { EvaluationInput } from "./types.js";

const INTERRUPTED = "Worker interrupted or timed out before this trial completed";

/**
 * Creates the record if needed and marks it running, returning how many trials it holds. A record
 * is started only while every trial is still queued, so no trial's model spend can be repeated.
 */
export async function startEvaluation(
  store: ArtifactStore,
  input: EvaluationInput,
): Promise<number> {
  return requireEvaluations(store).start(input, () => initialEvaluation(input, input.modelName));
}

/**
 * Fails a trial whose activity ended without recording an outcome (a lost or timed-out worker), or
 * that could not start because its images could not be built (`error`).
 */
export async function failTrial(
  store: ArtifactStore,
  input: EvaluationInput,
  index: number,
  error: string = INTERRUPTED,
): Promise<void> {
  return requireEvaluations(store).failTrial(input, input.id, index, error);
}

/** Records the evaluation's outcome once every trial has ended. */
export async function finishEvaluation(
  store: ArtifactStore,
  input: EvaluationInput,
): Promise<void> {
  return requireEvaluations(store).finish(input, input.id);
}

/** Fails an unfinished evaluation and every trial that has not recorded an outcome. */
export async function failEvaluation(
  store: ArtifactStore,
  input: EvaluationInput,
  error: string,
): Promise<void> {
  return requireEvaluations(store).fail(input, input.id, error);
}
