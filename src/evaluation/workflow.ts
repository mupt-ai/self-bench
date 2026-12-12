import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import {
  CancellationScope,
  ChildWorkflowCancellationType,
  condition,
  defineQuery,
  defineSignal,
  executeChild,
  isCancellation,
  ParentClosePolicy,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
} from "@temporalio/workflow";
import { trialTimeouts } from "../contracts/agent-limit.js";
import { MAX_PENDING_TRIAL_WORKFLOWS } from "../contracts/config/execution-limits.js";
import type { EvaluationBlocked, TrialGuardOutcome } from "../contracts/evaluation-guard.js";
import { scopeOf } from "../contracts/evaluation-scope.js";
import { harbor, record, task } from "../temporal/activity-options.js";
import { whenSandboxFree } from "../temporal/sandbox-capacity.js";
import type { EvaluationActivities } from "./activities.js";
import {
  addBenchmarkWith,
  type BenchmarkAddActivities,
  type BenchmarkAddInput,
} from "./benchmarks/add.js";
import {
  runEvaluationTrials,
  runGuardedEvaluation,
  runTrial,
  taskImagesReady,
} from "./guarded-run.js";
import type { ModelSummaryRequest } from "./summaries/model-summary.js";
import type { TaskAuditRequest } from "./summaries/task-audit.js";
import { trialInput } from "./trials/input.js";
import type { EvaluationInput, FailedTrial } from "./types.js";

export { runEvaluationTrials, runTrial, taskImagesReady };

/** Signal sent by `POST .../evaluations/<id>/resume` to unblock a paused evaluation workflow. */
export const resumeEvaluationSignal = defineSignal("resumeEvaluation");
/** Query exposing the current workflow-level blocked state, or null while running normally. */
export const evaluationGuardQuery = defineQuery<EvaluationBlocked | null>("evaluationGuard");

// A RepeatSpendError is final: retrying it cannot succeed and must not try to.
const REFUSED = ["RepeatSpendError"];
// One trial is one `harbor run` (trialTimeouts) plus its bundle and artifact transfers. A retry
// reaches Harbor only if no earlier attempt started the solver: one that never claimed the trial,
// returned the claim when its setup failed or its worker began stopping, or was lost with its
// worker before the solver started (executeTrial). Once a solver has started, a retry refuses with
// RepeatSpendError. The last attempt records its own setup failure on the trial.
const trial = (input: EvaluationInput) =>
  proxyActivities<EvaluationActivities>(
    harbor({
      timeout: trialTimeouts(input.agentMinutes, input.taskMinutes).activityMs,
      attempts: 3,
      final: REFUSED,
      heartbeat: "2 minutes",
    }),
  );
// Grading runs over persisted solver artifacts without calling any solver LLM.
const grading = (input: EvaluationInput) =>
  proxyActivities<EvaluationActivities>(
    harbor({
      timeout: trialTimeouts(input.agentMinutes, input.taskMinutes).activityMs,
      attempts: 3,
      heartbeat: "2 minutes",
    }),
  );
// Building a large task's two images from cold takes minutes; retrying once covers a lost worker.
const prepare = () =>
  proxyActivities<EvaluationActivities>(
    harbor({ timeout: "90 minutes", attempts: 2, heartbeat: "2 minutes" }),
  );
const records = proxyActivities<EvaluationActivities>(record({ final: REFUSED }));
// One Pi call, which gives up after five minutes, and the write of what it said.
const explaining = proxyActivities<EvaluationActivities>(
  task({ timeout: "10 minutes", attempts: 2 }),
);
// What a person asked for in the app runs once; they can ask again.
const asked = proxyActivities<EvaluationActivities>(task({ timeout: "10 minutes", attempts: 1 }));
// One Pi call over every chosen configuration's evidence, which may take up to twelve minutes.
const summarizing = proxyActivities<EvaluationActivities>(
  task({ timeout: "15 minutes", attempts: 1 }),
);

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
    prepareTaskImages: (trialInput) =>
      whenSandboxFree(() => prepare().prepareTaskImages(trialInput)),
  });
  try {
    if (!patched("eval-failure-guard-v1")) {
      await runEvaluationTrials(
        input,
        records,
        async (input, index) => {
          await ready(index);
          await executeChild(selfBenchSolverTrialWorkflow, {
            workflowId: `${workflowId}/trial/${index}`,
            args: [trialInput(input, index), index],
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
      records,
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
            grading(single).gradeSolverTrial(single, index),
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
    await CancellationScope.nonCancellable(() => records.failSolverEvaluation(input));
  }
}

/** Runs one trial of an evaluation and returns its compact guard outcome. */
export async function selfBenchSolverTrialWorkflow(
  input: EvaluationInput,
  index: number,
): Promise<TrialGuardOutcome> {
  const outcome = await runTrial(
    input,
    index,
    {
      runSolverTrial: (t, i) => whenSandboxFree(() => trial(t).runSolverTrial(t, i)),
      gradeSolverTrial: (t, i) => whenSandboxFree(() => grading(t).gradeSolverTrial(t, i)),
    },
    records,
  );
  if (input.explainFailures) {
    const bundleKey = input.tasks[0]?.bundleKey;
    try {
      await startChild(selfBenchFailedTrialWorkflow, {
        workflowId: `${workflowInfo().workflowId}/explain`,
        args: [{ ...scopeOf(input), id: input.id, index, ...(bundleKey ? { bundleKey } : {}) }],
        parentClosePolicy: ParentClosePolicy.ABANDON,
      });
    } catch (error) {
      // Someone asked for this trial's explanation already (Explain Failure in the app).
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }
  return outcome;
}

/**
 * Explains why a trial failed its tests (failure-summary.ts), after the trial has ended: started
 * by the trial itself, or by the app (failureExplainer), under the same workflow ID.
 */
export async function selfBenchFailedTrialWorkflow(trial: FailedTrial): Promise<void> {
  await (trial.explanation ? asked : explaining).explainSolverTrial(trial);
}

/**
 * Adds a Harbor registry dataset as a benchmark (benchmark-add.ts). The freeze runs on a Harbor
 * worker: downloading a large dataset takes minutes, and a refused task fails it at once.
 */
export async function selfBenchBenchmarkAddWorkflow(input: BenchmarkAddInput): Promise<void> {
  const freezing = proxyActivities<BenchmarkAddActivities>(
    harbor({
      timeout: "30 minutes",
      attempts: 2,
      final: ["UnsafeHarborTaskError"],
      heartbeat: "2 minutes",
    }),
  );
  const settling = proxyActivities<BenchmarkAddActivities>(record());
  await addBenchmarkWith(
    {
      freezeBenchmarkTasks: freezing.freezeBenchmarkTasks,
      finishBenchmark: settling.finishBenchmark,
      failBenchmark: settling.failBenchmark,
    },
    input,
  );
}

/** Audits whether a task is fair from its failed attempts (task-audit.ts), on the app's request. */
export async function selfBenchTaskAuditWorkflow(request: TaskAuditRequest): Promise<void> {
  await asked.auditSolverTask(request);
}

/** Summarizes the configurations a person chose in one reply (model-summary.ts). */
export async function selfBenchModelSummaryWorkflow(request: ModelSummaryRequest): Promise<void> {
  await summarizing.summarizeSolverModels(request);
}

/** Re-grades selected trials from their persisted solver artifacts without re-running the solver. */
export async function selfBenchRegradeWorkflow(
  input: EvaluationInput,
  indices: number[],
): Promise<void> {
  const limit = Math.min(MAX_PENDING_TRIAL_WORKFLOWS, input.maxTrials ?? Number.POSITIVE_INFINITY);
  let next = 0;
  const lane = async () => {
    while (next < indices.length) {
      const index = indices[next++];
      if (index === undefined) break;
      const single = trialInput(input, index);
      try {
        await whenSandboxFree(() => grading(single).gradeSolverTrial(single, index));
      } catch (error) {
        if (isCancellation(error)) throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(indices.length, limit) }, lane));
}
