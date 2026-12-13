import { isValidReward, trialPassed, trialScore } from "../contracts/scoring.js";
import type { Harness } from "../gateway/routing.js";
import { costTotal } from "./cost/total.js";
import { eligibleTrial } from "./eligible.js";
import { trialMinutes } from "./trials/attempt-minutes.js";
import type { EvaluationRun, EvaluationTrial } from "./types.js";

/**
 * Single source of truth for trial outcomes, latest-attempt selection, and fixed-cohort scoring.
 * Both public releases (`src/public/`) and the app's Results page / chart (`review/src/web/evaluation/`)
 * compute scores through this module so accuracy, cost, time, coverage, and drill-down attempts never disagree.
 */

export type TrialOutcome =
  | "passed"
  | "failed"
  | "unscored"
  | "error"
  | "cancelled"
  | "running"
  | "queued";

/** One trial with the evaluation run and array position it came from. */
export interface TrialAttempt {
  trial: EvaluationTrial;
  run: EvaluationRun;
  index: number;
}

/** Pointer to the exact scored attempt for one task, used for chart drill-downs and release detail. */
interface ScoredAttemptRef {
  task: string;
  runId: string;
  trialIndex: number;
  sourceRunId: string;
  taskId: string;
  harness: Harness;
}

/** Breakdown of one setting's performance over an explicit fixed task cohort. */
export interface CohortScore {
  /** Number of tasks in the fixed cohort (the denominator of `accuracy`). */
  cohort: number;
  /** Cohort tasks with at least one attempt of any status. */
  attempted: number;
  /** Cohort tasks with an eligible graded trial. */
  graded: number;
  /** Cohort tasks with a passing eligible graded trial (`reward === 1`). */
  passed: number;
  /** Cohort tasks with no eligible trial whose latest attempt errored or failed model verification. */
  errors: number;
  /** Cohort tasks that completed and graded (0/1, verified) but lacked a valid cost. */
  unpriced: number;
  /** Fixed-cohort pass percentage: `(passed / cohort) * 100`, or `0` when the cohort is empty. */
  accuracy: number;
  /** Mean model API cost per priced graded task (`0` when `costedTasks === 0`). */
  costPerTaskUsd: number;
  totalCostUsd: number;
  costedTasks: number;
  /** Mean agent/wall-clock minutes per timed graded task; absent when none were timed. */
  minutesPerTask?: number;
  /** Exact graded attempts in cohort order that produced these figures. */
  attempts: ScoredAttemptRef[];
}

export function trialOutcome(trial: EvaluationTrial): TrialOutcome {
  if (trial.status === "queued" || trial.status === "running") return trial.status;
  if (trial.status === "failed")
    return /^Cancelled\b/.test(trial.error ?? "") ? "cancelled" : "error";
  const score = trialScore(trial);
  if (score === undefined) return "unscored";
  return trialPassed(trial) ? "passed" : "failed";
}

/** True when a trial finished with a verified score in [0, 1] but had no valid cost. */
function isUnpricedGraded(trial: EvaluationTrial): boolean {
  const score = trialScore(trial);
  const cost = trial.apiCostUsd;
  return (
    trial.status === "completed" &&
    !trial.cyberBlocked &&
    trial.modelVerified === true &&
    isValidReward(score) &&
    !(typeof cost === "number" && Number.isFinite(cost) && cost >= 0)
  );
}

/** Classifies a non-eligible attempt for fixed-cohort breakdowns. */
export function nonEligibleKind(trial: EvaluationTrial): "unpriced" | "error" | "other" {
  if (isUnpricedGraded(trial)) return "unpriced";
  if (
    trialOutcome(trial) === "error" ||
    (trial.status === "completed" && trial.modelVerified === false)
  )
    return "error";
  return "other";
}

function isInFlight(trial: EvaluationTrial): boolean {
  return trial.status === "running" || trial.status === "queued";
}

/**
 * Canonical trial recency order:
 * 1. Active (`running` / `queued`) attempts supersede finished non-eligible attempts.
 * 2. Later completion timestamp (`trial.finishedAt ?? run.finishedAt`) for finished attempts, or
 *    later start/creation timestamp (`trial.startedAt ?? run.createdAt`) for in-flight attempts.
 * 3. Ties break by `run.createdAt`, `run.id`, and trial index.
 */
export function laterAttempt(left: TrialAttempt, right: TrialAttempt): boolean {
  const order = (attempt: TrialAttempt) => {
    const active = isInFlight(attempt.trial);
    const timestamp = active
      ? (attempt.trial.startedAt ?? attempt.run.createdAt)
      : (attempt.trial.finishedAt ??
        attempt.run.finishedAt ??
        attempt.trial.startedAt ??
        attempt.run.createdAt);
    return [
      active ? "1" : "0",
      timestamp,
      attempt.run.createdAt,
      attempt.run.id,
      String(attempt.index).padStart(8, "0"),
    ];
  };
  const [a, b] = [order(left), order(right)];
  for (let position = 0; position < a.length; position += 1) {
    const [x = "", y = ""] = [a[position], b[position]];
    if (x !== y) return x > y;
  }
  return false;
}

/** Picks the latest eligible attempt for a task, or while none exists, the latest attempt of any kind. */
export function bestAttempt(attempts: readonly TrialAttempt[]): TrialAttempt | undefined {
  let eligible: TrialAttempt | undefined;
  let fallback: TrialAttempt | undefined;
  for (const attempt of attempts) {
    if (eligibleTrial(attempt.trial)) {
      if (!eligible || laterAttempt(attempt, eligible)) eligible = attempt;
    } else if (!fallback || laterAttempt(attempt, fallback)) {
      fallback = attempt;
    }
  }
  return eligible ?? fallback;
}

/**
 * Scores one setting over an explicit fixed task `cohort`.
 * Headline `accuracy` is always `passed / cohort.length * 100`, so adding a partial run never
 * shrinks the cohort or silently alters another setting's accuracy; `attempted`, `graded`,
 * `errors`, and `unpriced` report partial coverage and non-gradable attempts separately.
 */
export function scoreCohort(
  cohort: readonly string[],
  eligibleByTask: ReadonlyMap<string, TrialAttempt>,
  latestByTask?: ReadonlyMap<string, TrialAttempt>,
): CohortScore {
  let attempted = 0;
  let graded = 0;
  let passed = 0;
  let errors = 0;
  let unpriced = 0;
  const gradedTrials: EvaluationTrial[] = [];
  const attempts: ScoredAttemptRef[] = [];

  for (const task of cohort) {
    const eligible = eligibleByTask.get(task);
    if (eligible) {
      attempted += 1;
      graded += 1;
      if (trialPassed(eligible.trial)) passed += 1;
      gradedTrials.push(eligible.trial);
      attempts.push({
        task,
        runId: eligible.run.id,
        trialIndex: eligible.index,
        sourceRunId: eligible.trial.runId,
        taskId: eligible.trial.taskId,
        harness: eligible.trial.harness,
      });
      continue;
    }
    const latest = latestByTask?.get(task);
    if (!latest) continue;
    attempted += 1;
    const kind = nonEligibleKind(latest.trial);
    if (kind === "unpriced") unpriced += 1;
    else if (kind === "error") errors += 1;
  }

  const costs = costTotal(gradedTrials);
  const minutes = gradedTrials.flatMap((trial) => trialMinutes(trial) ?? []);
  return {
    cohort: cohort.length,
    attempted,
    graded,
    passed,
    errors,
    unpriced,
    accuracy: cohort.length > 0 ? (passed / cohort.length) * 100 : 0,
    costPerTaskUsd: costs.perTask ?? 0,
    totalCostUsd: costs.total,
    costedTasks: costs.known,
    ...(minutes.length
      ? { minutesPerTask: minutes.reduce((sum, value) => sum + value, 0) / minutes.length }
      : {}),
    attempts,
  };
}
