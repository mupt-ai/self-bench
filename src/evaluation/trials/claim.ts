import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../../artifacts/index.js";
import { RepeatSpendError, updateEvaluation } from "../store.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";

/** A trial left for another worker because this one is stopping; its solver never started. */
export class WorkerStoppingError extends Error {
  override name = "WorkerStoppingError";
  constructor() {
    super("Worker stopped before the solver started");
  }
}

/**
 * One attempt's hold on a trial. An attempt claims the trial (`queued` -> `running`) under a UUID
 * of its own and marks `solverStartedAt` just before Harbor starts. Backed by conditional Postgres
 * row updates and `trial_attempts` when `store.evaluations` is present; falls back to local updates
 * only in DB-less local mode.
 */
export async function claimTrial(store: ArtifactStore, input: EvaluationInput, index: number) {
  const id = randomUUID();
  if (store.evaluations) {
    const evaluations = store.evaluations;
    const { run, trial } = await evaluations.claimTrial(input, input.id, index, id);
    return {
      run,
      trial,
      save: () => evaluations.saveTrial(input, input.id, index, id, trial).then(() => undefined),
      startSolver: async () => {
        const startedAt = new Date().toISOString();
        await evaluations.startSolver(input, input.id, index, id, startedAt);
        trial.solverStartedAt = startedAt;
      },
      requeue: () => evaluations.requeueTrial(input, input.id, index, id).then(() => undefined),
    };
  }
  const update = (change: (run: EvaluationRun) => unknown) =>
    updateEvaluation(store, input, input.id, change);
  const run = await update((current) => {
    const trial = current.trials[index];
    const abandoned = trial?.status === "running" && !!trial.claim && !trial.solverStartedAt;
    if (current.status !== "running" || (trial?.status !== "queued" && !abandoned))
      throw new RepeatSpendError();
    trial.status = "running";
    trial.claim = id;
    trial.startedAt = new Date().toISOString();
  });
  const held = (latest: EvaluationRun) => {
    const current = latest.trials[index];
    return latest.status === "running" && current?.status === "running" && current.claim === id
      ? current
      : undefined;
  };
  const trial = run.trials[index] as EvaluationTrial;
  return {
    run,
    trial,
    save: () =>
      update((latest) => {
        if (!held(latest)) return false;
        latest.trials[index] = trial;
      }).then(() => undefined),
    startSolver: async () => {
      const startedAt = new Date().toISOString();
      await update((latest) => {
        const current = held(latest);
        if (!current) throw new RepeatSpendError();
        current.solverStartedAt = startedAt;
      });
      trial.solverStartedAt = startedAt;
    },
    requeue: () =>
      update((latest) => {
        const current = held(latest);
        if (!current) return false;
        current.status = "queued";
        delete current.startedAt;
        delete current.claim;
        delete current.solverStartedAt;
      }).then(() => undefined),
  };
}
