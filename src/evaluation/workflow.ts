import {
  ActivityFailure,
  ApplicationFailure,
  WorkflowExecutionAlreadyStartedError,
} from "@temporalio/common";
import {
  CancellationScope,
  ChildWorkflowCancellationType,
  executeChild,
  isCancellation,
  ParentClosePolicy,
  proxyActivities,
  startChild,
  workflowInfo,
} from "@temporalio/workflow";
import { trialTimeouts } from "../contracts/agent-limit.js";
import { MAX_PENDING_TRIAL_WORKFLOWS } from "../contracts/config/execution-limits.js";
import { scopeOf } from "../contracts/evaluation-scope.js";
import { harbor, record, task } from "../temporal/activity-options.js";
import { whenSandboxFree } from "../temporal/sandbox-capacity.js";
import type { EvaluationActivities } from "./activities.js";
import {
  addBenchmarkWith,
  type BenchmarkAddActivities,
  type BenchmarkAddInput,
} from "./benchmarks/add.js";
import type { ModelSummaryRequest } from "./summaries/model-summary.js";
import type { TaskAuditRequest } from "./summaries/task-audit.js";
import { preparesTaskImages, trialInput } from "./trials/input.js";
import { TASK_IMAGES_FAILED } from "./trials/refusal.js";
import type { EvaluationInput, FailedTrial } from "./types.js";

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
  const ready = taskImagesReady(input, {
    prepareTaskImages: (trialInput) =>
      whenSandboxFree(() => prepare().prepareTaskImages(trialInput)),
  });
  try {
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
      Math.min(MAX_PENDING_TRIAL_WORKFLOWS, input.maxTrials ?? Number.POSITIVE_INFINITY),
    );
  } catch {
    await CancellationScope.nonCancellable(() => records.failSolverEvaluation(input));
  }
}

/**
 * Waits, per trial, for its task's images: the first trial of each task builds them once
 * (prepareTaskImages) and the task's other trials wait on that build. An image the provider could
 * not build (TASK_IMAGES_FAILED) fails each of the task's trials before it starts; any other
 * failure only means the trials build as they did before.
 */
export function taskImagesReady(
  input: EvaluationInput,
  harbor: Pick<EvaluationActivities, "prepareTaskImages">,
): (index: number) => Promise<void> {
  if (!preparesTaskImages(input.sandbox)) return async () => undefined;
  const builds = new Map<number, Promise<void>>();
  return (index) => {
    const task = Math.floor(index / input.harnesses.length);
    let build = builds.get(task);
    if (!build) {
      build = harbor.prepareTaskImages(trialInput(input, index)).then(
        () => undefined,
        (error) => {
          if (isCancellation(error)) throw error;
          const cause = error instanceof ActivityFailure ? error.cause : undefined;
          if (cause instanceof ApplicationFailure && cause.type === TASK_IMAGES_FAILED) throw cause;
        },
      );
      builds.set(task, build);
    }
    return build;
  };
}

/**
 * Runs one trial of an evaluation; in an evaluation that explains failures, starts its explain
 * workflow without waiting so explanations never hold the evaluation's place.
 */
export async function selfBenchSolverTrialWorkflow(
  input: EvaluationInput,
  index: number,
): Promise<void> {
  await runTrial(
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
      await runTrial(
        single,
        index,
        {
          runSolverTrial: async (t, i) => {
            await whenSandboxFree(() => grading(t).gradeSolverTrial(t, i));
          },
        },
        records,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(indices.length, limit) }, lane));
}

/** Runs one trial; a failed activity fails only that trial, while cancellation propagates. */
export async function runTrial(
  input: EvaluationInput,
  index: number,
  harbor: {
    runSolverTrial(input: EvaluationInput, index: number): Promise<unknown>;
    gradeSolverTrial?(input: EvaluationInput, index: number): Promise<void>;
  },
  records: Pick<EvaluationActivities, "failSolverTrial">,
): Promise<void> {
  try {
    const outcome = await harbor.runSolverTrial(input, index);
    if (
      harbor.gradeSolverTrial &&
      typeof outcome === "object" &&
      outcome !== null &&
      "needsGrading" in outcome &&
      outcome.needsGrading === true
    ) {
      await harbor.gradeSolverTrial(input, index);
    }
  } catch (error) {
    if (isCancellation(error)) throw error;
    // A trial whose images could not be built fails with why, before it ran.
    const unbuilt =
      error instanceof ApplicationFailure && error.type === TASK_IMAGES_FAILED
        ? error.message
        : undefined;
    await records.failSolverTrial(input, index, unbuilt);
  }
}

/**
 * Starts the evaluation, runs its trials with at most `concurrency` in flight, then records the
 * outcome. A trial that fails without recording one fails only that trial; a cancellation stops
 * the rest once every running trial has recorded where it ended.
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
