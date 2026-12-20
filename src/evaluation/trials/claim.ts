import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { TrialActivity } from "../../contracts/trial-activity.js";
import { requireEvaluations } from "../store.js";
import type { EvaluationInput } from "../types.js";

/** A trial left for another worker because this one is stopping; its solver never started. */
export class WorkerStoppingError extends Error {
  override name = "WorkerStoppingError";
  constructor() {
    super("Worker stopped before the solver started");
  }
}

/**
 * One attempt's hold on a trial. An attempt claims the trial (`queued` -> `running`) under a UUID
 * of its own and marks `solverStartedAt` just before Harbor starts, backed by conditional Postgres
 * row updates and `trial_attempts`.
 */
export async function claimTrial(store: ArtifactStore, input: EvaluationInput, index: number) {
  const id = randomUUID();
  const evaluations = requireEvaluations(store);
  const { run, trial } = await evaluations.claimTrial(input, input.id, index, id);
  return {
    claimId: id,
    run,
    trial,
    save: () => evaluations.saveTrial(input, input.id, index, id, trial).then(() => undefined),
    saveActivity: (activity: TrialActivity) =>
      evaluations.saveTrialActivity(input, input.id, index, id, activity),
    startSolver: async () => {
      const startedAt = new Date().toISOString();
      await evaluations.startSolver(input, input.id, index, id, startedAt);
      trial.solverStartedAt = startedAt;
    },
    requeue: () => evaluations.requeueTrial(input, input.id, index, id).then(() => undefined),
  };
}
