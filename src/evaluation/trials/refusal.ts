import { ApplicationFailure } from "@temporalio/common";
import { failureMessage } from "../../lib/transport.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import { WorkerStoppingError } from "./claim.js";

/**
 * A trial setup failure that every attempt would meet again (a missing or oversized bundle, an
 * unusable credential, an unsupported Harbor): the trial fails at once instead of retrying.
 */
export function refuseTrial(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, "TrialRefused");
}

/** Why a task's images could not be readied: its trials fail with it, before any spends. */
export const TASK_IMAGES_FAILED = "TaskImagesFailed";

export function taskImagesFailed(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, TASK_IMAGES_FAILED);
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
