import {
  ChildWorkflowCancellationType,
  condition,
  defineQuery,
  defineSignal,
  executeChild,
  ParentClosePolicy,
  patched,
  setHandler,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
import { MAX_PENDING_TRIAL_WORKFLOWS } from "../../contracts/config/execution-limits.js";
import type { EvaluationBlocked } from "../../contracts/evaluation-guard.js";
import { trialInput } from "../../evaluation/trials/input.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { nonCancellable } from "../shared/cancellation.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";
import { runEvaluationTrials, runGuardedEvaluation, taskImagesReady } from "./guarded-run.js";
import { evaluationRecords, gradingActivities, prepareActivities } from "./proxies.js";
import { selfBenchSolverTrialWorkflow } from "./run-trial.js";

/** Signal sent by `POST .../evaluations/<id>/resume` to unblock a paused evaluation workflow. */
export const resumeEvaluationSignal = defineSignal("resumeEvaluation");
/** Query exposing the current workflow-level blocked state, or null while running normally. */
export const evaluationGuardQuery = defineQuery<EvaluationBlocked | null>("evaluationGuard");

/** Runs each trial as its own child workflow under `<evaluation workflow ID>/trial/<index>`. */
export async function selfBenchEvaluationRunWorkflow(input: EvaluationInput): Promise<void> {
  const { workflowId } = workflowInfo();
  let blockedState: EvaluationBlocked | null = null;
  let resumeCount = 0;
  let blockedAtResumeCount = 0;
  setHandler(resumeEvaluationSignal, () => {
    resumeCount += 1;
  });
  setHandler(evaluationGuardQuery, () => blockedState);
  const concurrency = Math.min(
    MAX_PENDING_TRIAL_WORKFLOWS,
    input.maxTrials ?? Number.POSITIVE_INFINITY,
  );
  const ready = taskImagesReady(input, {
    prepareTaskImages: (single) =>
      whenSandboxFree(() => prepareActivities().prepareTaskImages(single)),
  });
  try {
    if (!patched("eval-failure-guard-v1")) {
      await runEvaluationTrials(
        input,
        evaluationRecords,
        async (runInput, index) => {
          await ready(index);
          await executeChild(selfBenchSolverTrialWorkflow, {
            workflowId: `${workflowId}/trial/${index}`,
            args: [trialInput(runInput, index), index],
            cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
            parentClosePolicy: ParentClosePolicy.TERMINATE,
          });
        },
        concurrency,
      );
      return;
    }
    await runGuardedEvaluation(
      input,
      evaluationRecords,
      {
        prepare: (index, attempt) => ready(index, attempt > 1),
        solve: (runInput, index, attempt) =>
          executeChild(selfBenchSolverTrialWorkflow, {
            workflowId:
              attempt === 1
                ? `${workflowId}/trial/${index}`
                : `${workflowId}/trial/${index}/retry/${attempt}`,
            args: [trialInput(runInput, index), index],
            cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
            parentClosePolicy: ParentClosePolicy.TERMINATE,
          }),
        gradeOnly: async (runInput, index) => {
          const single = trialInput(runInput, index);
          const outcome = await whenSandboxFree(() =>
            gradingActivities(single).gradeSolverTrial(single, index),
          );
          return (
            outcome ?? {
              outcome: "graded",
              phase: "grade",
              solverStarted: true,
              solverArchiveKey: "preserved",
            }
          );
        },
        sleep,
        waitForResume: async () => {
          await condition(() => resumeCount > blockedAtResumeCount);
        },
        onBlockedChange: (next) => {
          // Capture the resume baseline synchronously before setEvaluationBlocked persists `blocked`,
          // so an early resume signal delivered while the activity is completing is never missed.
          if (next) blockedAtResumeCount = resumeCount;
          blockedState = next;
        },
      },
      concurrency,
    );
  } catch {
    await nonCancellable(() => evaluationRecords.failSolverEvaluation(input));
  }
}
