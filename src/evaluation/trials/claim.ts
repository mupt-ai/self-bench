import { randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { TrialActivity } from "../../contracts/trial-activity.js";
import { failureMessage } from "../../lib/transport.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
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
    requeue: () => evaluations.requeueTrial(input, input.id, index, id),
  };
}

/** Only an initial sandbox refusal escapes the native runner as capacity. The workflow
 * can wait for it even on the last activity attempt. */
export function trialFailure(
  error: unknown,
  fallback: string,
  redact: (text: string) => string,
  { stopped, retry, signal }: { stopped: boolean; retry: boolean; signal: AbortSignal | undefined },
) {
  if (error instanceof SandboxCapacityError && !signal?.aborted)
    return {
      failure: ApplicationFailure.nonRetryable(redact(error.message), SandboxCapacityError.type),
      retry: true,
    };
  const failure = stopped
    ? new WorkerStoppingError()
    : new Error(redact(error instanceof Error ? failureMessage(error) : fallback));
  // A stop can surface through a step that refuses its own failures (refuseWithoutRetry).
  return {
    failure,
    retry:
      retry &&
      !signal?.aborted &&
      (stopped || !(error instanceof ApplicationFailure && error.nonRetryable)),
  };
}
