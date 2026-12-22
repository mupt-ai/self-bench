import { ActivityFailure, ApplicationFailure } from "@temporalio/common";
import type { EvaluationBlocked, TrialGuardOutcome } from "../../contracts/evaluation-guard.js";
import type { EvaluationActivities } from "../../evaluation/activities.js";
import {
  DEFAULT_GUARD_POLICY,
  type GuardPolicy,
  runGuardedEvaluationTrials,
} from "../../evaluation/failure-guard.js";
import { preparesTaskImages, trialInput } from "../../evaluation/trials/input.js";
import { TASK_IMAGES_FAILED } from "../../evaluation/trials/refusal.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { rethrowCancellation } from "../shared/cancellation.js";

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "Trial failed");
}

/**
 * Runs an evaluation with the workflow failure guard:
 * - starts the evaluation record once
 * - gates fanout on a real graded probe trial (score 0 counts; timeouts/blocks do not)
 * - applies bounded durable backoff to safe pre-solver or grading-only retries
 * - pauses scheduling with explicit `run.blocked` reason on shared outages until resumed or cancelled
 */
export async function runGuardedEvaluation(
  input: EvaluationInput,
  records: Pick<
    EvaluationActivities,
    | "startSolverEvaluation"
    | "failSolverTrial"
    | "finishSolverEvaluation"
    | "setEvaluationBlocked"
    | "requeueUnsolvedTrial"
  >,
  ops: {
    prepare(index: number, attempt: number): Promise<void>;
    solve(input: EvaluationInput, index: number, attempt: number): Promise<TrialGuardOutcome>;
    gradeOnly(input: EvaluationInput, index: number): Promise<TrialGuardOutcome>;
    sleep(ms: number): Promise<void>;
    waitForResume(): Promise<void>;
    onBlockedChange?(blocked: EvaluationBlocked | null): void;
    now?: () => string;
  },
  concurrency: number,
  policy: GuardPolicy = DEFAULT_GUARD_POLICY,
): Promise<void> {
  const totalTrials = await records.startSolverEvaluation(input);
  await runGuardedEvaluationTrials(
    totalTrials,
    concurrency,
    {
      async runTrial(index, attempt) {
        try {
          await ops.prepare(index, attempt);
        } catch (error) {
          rethrowCancellation(error);
          const message =
            error instanceof ApplicationFailure && error.type === TASK_IMAGES_FAILED
              ? error.message
              : extractErrorMessage(error);
          await records.failSolverTrial(input, index, message);
          return {
            outcome: "failed",
            phase: "prepare",
            error: message,
            solverStarted: false,
          };
        }
        try {
          return await ops.solve(input, index, attempt);
        } catch (error) {
          rethrowCancellation(error);
          const message = extractErrorMessage(error);
          await records.failSolverTrial(input, index);
          // Fail closed: an unexpected child crash/timeout may have already started the solver.
          return {
            outcome: "failed",
            phase: "solve",
            error: message,
            solverStarted: true,
          };
        }
      },
      async gradeOnly(index) {
        try {
          return await ops.gradeOnly(input, index);
        } catch (error) {
          rethrowCancellation(error);
          return {
            outcome: "failed",
            phase: "grade",
            error: extractErrorMessage(error),
            solverStarted: true,
            solverArchiveKey: "preserved",
          };
        }
      },
      requeueUnsolved: (index) => records.requeueUnsolvedTrial(input, index),
      setBlocked: async (blocked) => {
        ops.onBlockedChange?.(blocked);
        await records.setEvaluationBlocked(input, blocked);
      },
      sleep: ops.sleep,
      waitForResume: ops.waitForResume,
      now: ops.now ?? (() => new Date().toISOString()),
    },
    policy,
  );
  await records.finishSolverEvaluation(input);
}

export function taskImagesReady(
  input: EvaluationInput,
  harbor: Pick<EvaluationActivities, "prepareTaskImages">,
): (index: number, forceRetry?: boolean) => Promise<void> {
  if (!preparesTaskImages(input.sandbox)) return async () => undefined;
  const builds = new Map<number, Promise<void>>();
  return (index, forceRetry = false) => {
    const task = Math.floor(index / input.harnesses.length);
    if (forceRetry) builds.delete(task);
    let build = builds.get(task);
    if (!build) {
      build = harbor.prepareTaskImages(trialInput(input, index)).then(
        () => undefined,
        (error) => {
          rethrowCancellation(error);
          const cause = error instanceof ActivityFailure ? error.cause : undefined;
          if (cause instanceof ApplicationFailure && cause.type === TASK_IMAGES_FAILED) throw cause;
        },
      );
      builds.set(task, build);
    }
    return build;
  };
}

function isGuardOutcome(value: unknown): value is TrialGuardOutcome {
  return (
    typeof value === "object" &&
    value !== null &&
    "outcome" in value &&
    typeof value.outcome === "string"
  );
}

/** Runs one trial; a failed activity fails only that trial, while cancellation propagates. */
export async function runTrial(
  input: EvaluationInput,
  index: number,
  harbor: {
    runSolverTrial(input: EvaluationInput, index: number): Promise<unknown>;
    gradeSolverTrial?(input: EvaluationInput, index: number): Promise<unknown>;
  },
  records: Pick<EvaluationActivities, "failSolverTrial">,
): Promise<TrialGuardOutcome> {
  try {
    const result = await harbor.runSolverTrial(input, index);
    if (
      harbor.gradeSolverTrial &&
      typeof result === "object" &&
      result !== null &&
      "needsGrading" in result &&
      result.needsGrading === true
    ) {
      const graded = await harbor.gradeSolverTrial(input, index);
      return isGuardOutcome(graded)
        ? graded
        : { outcome: "graded", phase: "grade", solverStarted: true };
    }
    if (
      typeof result === "object" &&
      result !== null &&
      "outcome" in result &&
      isGuardOutcome(result.outcome)
    ) {
      return result.outcome;
    }
    return { outcome: "graded", phase: "grade", solverStarted: true };
  } catch (error) {
    rethrowCancellation(error);
    const unbuilt =
      error instanceof ApplicationFailure && error.type === TASK_IMAGES_FAILED
        ? error.message
        : undefined;
    await records.failSolverTrial(input, index, unbuilt);
    return {
      outcome: "failed",
      phase: unbuilt ? "prepare" : "solve",
      error: unbuilt ?? extractErrorMessage(error),
      solverStarted: !unbuilt,
    };
  }
}

/**
 * Legacy unguarded evaluation scheduler preserved for Temporal replay of in-flight workflows
 * started before `patched("eval-failure-guard-v1")`.
 */
export async function runEvaluationTrials(
  input: EvaluationInput,
  records: Pick<
    EvaluationActivities,
    "startSolverEvaluation" | "failSolverTrial" | "finishSolverEvaluation"
  >,
  solve: (input: EvaluationInput, index: number) => Promise<void>,
  concurrency: number,
): Promise<void> {
  const trials = await records.startSolverEvaluation(input);
  let next = 0;
  const lane = async () => {
    while (next < trials) {
      const index = next;
      next += 1;
      await runTrial(input, index, { runSolverTrial: solve }, records);
    }
  };
  const lanes = await Promise.allSettled(
    Array.from({ length: Math.min(trials, concurrency) }, lane),
  );
  const failure = lanes.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  await records.finishSolverEvaluation(input);
}
