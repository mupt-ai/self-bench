import type {
  EvaluationBlocked,
  EvaluationBlockedCategory,
  TrialGuardOutcome,
} from "../contracts/evaluation-guard.js";
import {
  canRetrySafely,
  categoryForFailure,
  classifyTrialFailure,
  type FailureKind,
  summarizeBlockReason,
} from "./failure-classifier.js";

export interface GuardPolicy {
  /** Bounded durable backoff delays (ms) before retrying a safe pre-solver or grading-only step. */
  readonly backoffMs: readonly number[];
  /** Max synthetic-zero/timeout probe trials before pausing fanout for operator inspection. */
  readonly maxUnprovenProbes: number;
  /** Consecutive transient shared failures (after bounded backoff) that stop new fanout. */
  readonly sharedTransientThreshold: number;
  /** Consecutive fatal shared failures (e.g. judge 424 / auth) that stop new fanout immediately. */
  readonly sharedFatalThreshold: number;
}

export const DEFAULT_GUARD_POLICY: GuardPolicy = {
  backoffMs: [30_000, 60_000, 120_000],
  maxUnprovenProbes: 2,
  sharedTransientThreshold: 2,
  sharedFatalThreshold: 1,
};

export interface GuardedTrialDriver {
  runTrial(index: number, attempt: number): Promise<TrialGuardOutcome>;
  gradeOnly(index: number): Promise<TrialGuardOutcome>;
  requeueUnsolved(index: number): Promise<boolean>;
  setBlocked(blocked: EvaluationBlocked | null): Promise<void>;
  sleep(ms: number): Promise<void>;
  waitForResume(): Promise<void>;
  now(): string;
}

interface BlockTrigger {
  readonly category: EvaluationBlockedCategory;
  readonly reason: string;
  readonly failedTrialIndex: number;
  readonly transient: boolean;
}

/**
 * Guarded evaluation trial scheduler for `selfBenchEvaluationRunWorkflow`:
 * 1. Gates fanout behind a first real graded trial (score 0 counts; synthetic timeouts/blocks do not).
 * 2. Applies bounded durable backoff only to safe pre-solver or grading-only retries (never paid solves).
 * 3. Stops scheduling on repeated shared infra/judge failures and waits durably for resume or cancel.
 */
export async function runGuardedEvaluationTrials(
  totalTrials: number,
  concurrency: number,
  driver: GuardedTrialDriver,
  policy: GuardPolicy = DEFAULT_GUARD_POLICY,
): Promise<void> {
  let probePassed = false;
  let unprovenProbes = 0;
  let consecutiveSharedFailures = 0;
  let nextIndex = 0;
  const attempts = new Map<number, number>();
  const retriedUnsolved = new Set<number>();
  const retriedRegrade = new Set<number>();
  const pendingRegrade: number[] = [];
  const pendingRetryUnsolved: number[] = [];

  const hasRemainingWork = () =>
    nextIndex < totalTrials || pendingRegrade.length > 0 || pendingRetryUnsolved.length > 0;

  const nextAttempt = (index: number) => {
    const count = (attempts.get(index) ?? 0) + 1;
    attempts.set(index, count);
    return count;
  };

  const executeWithBackoff = async (
    index: number,
    mode: "full" | "grade-only",
  ): Promise<TrialGuardOutcome> => {
    let outcome =
      mode === "grade-only"
        ? await driver.gradeOnly(index)
        : await driver.runTrial(index, nextAttempt(index));
    for (const delay of policy.backoffMs) {
      if (outcome.outcome !== "failed") break;
      const kind = classifyTrialFailure(outcome);
      if (kind !== "infra_transient" && kind !== "judge_transient") break;
      const safe = canRetrySafely(outcome);
      if (safe === "grade-only") {
        await driver.sleep(delay);
        outcome = await driver.gradeOnly(index);
      } else if (safe === "prepare-and-solve") {
        // Postgres-enforced check: only requeue if solver_started_at is still NULL.
        if (!(await driver.requeueUnsolved(index))) break;
        await driver.sleep(delay);
        outcome = await driver.runTrial(index, nextAttempt(index));
      } else {
        break;
      }
    }
    return outcome;
  };

  const preserveRetryable = async (
    index: number,
    outcome: TrialGuardOutcome,
    kind: FailureKind,
  ) => {
    // Never infinitely re-queue single-task failures or repeat the same phase retry after a pause.
    if (kind === "task_failure") return;
    if (outcome.phase === "grade" && outcome.solverArchiveKey) {
      if (!retriedRegrade.has(index) && !pendingRegrade.includes(index)) pendingRegrade.push(index);
      return;
    }
    if (
      !outcome.solverStarted &&
      !retriedUnsolved.has(index) &&
      (await driver.requeueUnsolved(index))
    ) {
      if (!pendingRetryUnsolved.includes(index)) pendingRetryUnsolved.push(index);
    }
  };

  const pauseAndWait = async (trigger: BlockTrigger) => {
    await driver.setBlocked({
      category: trigger.category,
      reason: trigger.reason,
      blockedAt: driver.now(),
      failedTrialIndex: trigger.failedTrialIndex,
      retryableGradingCount: pendingRegrade.length,
      transient: trigger.transient,
    });
    await driver.waitForResume();
    unprovenProbes = 0;
    consecutiveSharedFailures = 0;
    await driver.setBlocked(null);
  };

  while (hasRemainingWork()) {
    // 1. Drain grading-only retries first (never re-runs paid solvers).
    if (pendingRegrade.length > 0) {
      const index = pendingRegrade.shift();
      if (index === undefined) continue;
      retriedRegrade.add(index);
      const outcome = await executeWithBackoff(index, "grade-only");
      if (outcome.outcome === "graded") {
        probePassed = true;
        unprovenProbes = 0;
        consecutiveSharedFailures = 0;
        continue;
      }
      if (outcome.outcome === "failed") {
        const kind = classifyTrialFailure(outcome);
        await preserveRetryable(index, outcome, kind);
        if (hasRemainingWork()) {
          const category = categoryForFailure(kind);
          await pauseAndWait({
            category,
            reason: summarizeBlockReason(category, outcome.error),
            failedTrialIndex: index,
            transient: kind === "infra_transient" || kind === "judge_transient",
          });
        }
      }
      continue;
    }

    // 2. Probe phase: run one trial at a time until a real graded score proves the pipeline.
    if (!probePassed) {
      const retried = pendingRetryUnsolved.shift();
      const index = retried ?? nextIndex++;
      if (retried !== undefined) retriedUnsolved.add(retried);
      const outcome = await executeWithBackoff(index, "full");
      if (outcome.outcome === "graded") {
        probePassed = true;
        unprovenProbes = 0;
        consecutiveSharedFailures = 0;
        continue;
      }
      if (outcome.outcome === "unproven") {
        unprovenProbes += 1;
        if (unprovenProbes >= policy.maxUnprovenProbes && hasRemainingWork()) {
          await pauseAndWait({
            category: "probe",
            reason: `First ${unprovenProbes} probe trials finished without a real graded score (timeouts or safety blocks). Resume to continue probing or cancel.`,
            failedTrialIndex: index,
            transient: false,
          });
        }
        continue;
      }
      const kind = classifyTrialFailure(outcome);
      await preserveRetryable(index, outcome, kind);
      if (hasRemainingWork()) {
        const category = categoryForFailure(kind);
        await pauseAndWait({
          category,
          reason: summarizeBlockReason(category, outcome.error),
          failedTrialIndex: index,
          transient: kind === "infra_transient" || kind === "judge_transient",
        });
      }
      continue;
    }

    // 3. Guarded fanout: run up to `concurrency` trials until done or circuit-breaker trips.
    let blockTrigger: BlockTrigger | undefined;
    const pullNext = (): number | undefined => {
      if (blockTrigger) return undefined;
      const retry = pendingRetryUnsolved.shift();
      if (retry !== undefined) {
        retriedUnsolved.add(retry);
        return retry;
      }
      if (nextIndex < totalTrials) return nextIndex++;
      return undefined;
    };
    const lane = async () => {
      for (;;) {
        const index = pullNext();
        if (index === undefined) return;
        const outcome = await executeWithBackoff(index, "full");
        if (outcome.outcome === "graded") {
          consecutiveSharedFailures = 0;
          continue;
        }
        if (outcome.outcome === "unproven") continue;
        const kind = classifyTrialFailure(outcome);
        await preserveRetryable(index, outcome, kind);
        if (kind === "task_failure") continue;
        consecutiveSharedFailures += 1;
        const fatal = kind === "judge_fatal" || kind === "infra_fatal";
        const threshold = fatal ? policy.sharedFatalThreshold : policy.sharedTransientThreshold;
        if (!blockTrigger && consecutiveSharedFailures >= threshold) {
          const category = categoryForFailure(kind);
          blockTrigger = {
            category,
            reason: summarizeBlockReason(category, outcome.error),
            failedTrialIndex: index,
            transient: !fatal,
          };
        }
      }
    };
    const activeLanes = Math.min(
      Math.max(1, concurrency),
      pendingRetryUnsolved.length + (totalTrials - nextIndex),
    );
    const settled = await Promise.allSettled(Array.from({ length: activeLanes }, lane));
    const rejected = settled.find((entry) => entry.status === "rejected");
    if (rejected) throw rejected.reason;
    if (blockTrigger && hasRemainingWork()) {
      // After an outage clears and the operator resumes, re-probe one trial before fanning out.
      probePassed = false;
      await pauseAndWait(blockTrigger);
    }
  }
}
