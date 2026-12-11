import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { RunBatchRecord } from "../db/run-batches.js";
import { getEvaluation, initialEvaluation, saveEvaluation, updateEvaluation } from "./store.js";
import type { EvaluationRun } from "./types.js";

/** Cancels the Temporal workflow that runs an evaluation; a finished or unknown one is ignored. */
export type StopEvaluation = (scope: EvaluationScope, id: string) => Promise<void>;

/** Fails an unfinished run and its unfinished trials; returns false for a finished run. */
function markCancelled(run: EvaluationRun, login: string): boolean {
  if (run.status === "completed" || run.status === "failed") return false;
  const now = new Date().toISOString();
  run.status = "failed";
  run.error = `Cancelled by ${login}.`;
  run.finishedAt = now;
  for (const trial of run.trials) {
    if (trial.status === "queued" || trial.status === "running") {
      trial.status = "failed";
      trial.error = "Cancelled before this trial completed";
      trial.finishedAt = now;
    }
  }
  return true;
}

/**
 * Stops an unfinished evaluation. The record is failed first, so no trial can claim a start after
 * this and running trials' later saves are dropped; cancelling the workflow then aborts in-flight
 * Harbor processes.
 */
export async function cancelEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  login: string,
  stop: StopEvaluation,
): Promise<void> {
  const run = store.evaluations
    ? await store.evaluations.cancel(scope, id, login)
    : await updateEvaluation(store, scope, id, (current) => markCancelled(current, login));
  if (run.status !== "completed") await stop(scope, id);
}

/**
 * Deletes a run: cancels it if unfinished, then marks it deleted so lists omit it while keeping
 * its record for published releases that already show its trials.
 */
export async function deleteEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  login: string,
  stop: StopEvaluation,
): Promise<EvaluationRun> {
  const run = store.evaluations
    ? await store.evaluations.softDelete(scope, id, login)
    : await updateEvaluation(store, scope, id, (current) => {
        if (current.deletedAt) return false;
        markCancelled(current, login);
        current.deletedAt = new Date().toISOString();
        current.deletedBy = login;
      });
  if (run.status !== "completed") await stop(scope, id);
  return run;
}

/** Cancels every unfinished run of a batch, including runs never submitted. */
export async function cancelRunBatch(
  store: ArtifactStore,
  record: RunBatchRecord,
  login: string,
  stop: StopEvaluation,
): Promise<void> {
  for (const input of record.inputs) {
    if (!(await getEvaluation(store, record.scope, input.id, { includeOutput: false }))) {
      const run = initialEvaluation(input, input.modelName);
      markCancelled(run, login);
      if (store.evaluations) await store.evaluations.createIfAbsent(run);
      else await saveEvaluation(store, run).catch(() => undefined);
    }
    await cancelEvaluation(store, record.scope, input.id, login, stop);
  }
}
