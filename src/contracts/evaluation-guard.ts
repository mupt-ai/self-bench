/** Why an evaluation paused scheduling new trials instead of burning through the batch. */
export type EvaluationBlockedCategory = "infra" | "judge" | "probe";

/** Explicit paused/blocked state persisted on `EvaluationRun` while the Temporal workflow waits. */
export interface EvaluationBlocked {
  readonly category: EvaluationBlockedCategory;
  readonly reason: string;
  readonly blockedAt: string;
  readonly failedTrialIndex: number;
  /** Trials with preserved solver outputs (`solverArchiveKey`) ready for grading-only retry on resume. */
  readonly retryableGradingCount: number;
  /** True when the blocking outage looked transient (e.g. Docker Hub 429 / upstream 5xx). */
  readonly transient: boolean;
}

/**
 * Compact trial outcome returned from solver/grading activities to the evaluation workflow guard.
 * - `graded`: real verifier score recorded (score 0 counts); proves end-to-end grading works.
 * - `unproven`: trial finished with a synthetic zero or timeout (`verifierTimedOut`,
 *   `agentTimedOut`, or `cyberBlocked`); legitimate task outcome, but does not prove grading.
 * - `failed`: unscored failure in prepare, solve, or grade.
 */
export interface TrialGuardOutcome {
  readonly outcome: "graded" | "unproven" | "failed";
  readonly phase: "prepare" | "solve" | "grade";
  readonly error?: string;
  /** True once the solver was started (or when unknown/ambiguous); guards against duplicate spend. */
  readonly solverStarted: boolean;
  /** Present when solver outputs were persisted and grading can be safely retried without re-solving. */
  readonly solverArchiveKey?: string;
}
